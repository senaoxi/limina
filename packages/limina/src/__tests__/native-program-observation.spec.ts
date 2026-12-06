import { normalizeAbsolutePath } from '#utils/path';
import { renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'pathe';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { ANALYSIS_SCHEMA } from '../core/analysis-cache/contracts';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { nativeEvidenceSchema } from '../core/analysis-cache/native-evidence-schema';
import { occurrenceKey } from '../core/analysis-cache/semantic-state';
import { parseAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import { analyzeProjectDependencies } from '../core/build-graph/prepare';
import { collectSourceConfigCoverage } from '../core/build-graph/source-config-coverage';
import { SourceConfigDiscovery } from '../core/build-graph/source-config-discovery';
import { projectNativeDeclarationClosure } from '../core/typescript-semantic/native-closure';
import { createNativeDependencyContext } from '../core/typescript-semantic/native-context-factory';
import { NativeDependencyContext } from '../core/typescript-semantic/native-dependency-context';
import { collectNativeEvidence } from '../core/typescript-semantic/native-evidence-collection';
import { qualifiedNativeDependencyTarget } from '../core/typescript-semantic/native-fact-qualification';
import { observeNativeFileIdentity } from '../core/typescript-semantic/native-file-identity';
import { NativeObservationAdapter } from '../core/typescript-semantic/native-observation-adapter';
import { createNativeObservationContext } from '../core/typescript-semantic/native-observation-context';
import { NativeObservationError } from '../core/typescript-semantic/native-observation-failure';
import { nativeProgramFacts } from '../core/typescript-semantic/native-program-facts';
import { NativeProgramFrontier } from '../core/typescript-semantic/native-program-frontier';
import { nativeProgramRecords } from '../core/typescript-semantic/native-program-records';
import { parseTypeScriptProjectConfig } from '../core/typescript-semantic/project-references';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic/workspace-source-boundary';
import { collectValidatedWorkspaceContext } from '../core/workspace/validated-context';
import { nativeCollectionStatus } from '../domain/analysis/native-collection';
import { summarizeCompilationObligation } from '../domain/analysis/native-obligation';
import { projectNativeReferences } from '../domain/analysis/native-reference-projection';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { observeNativeIssuance } from './helpers/issued-observation';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const observed = observeNativeIssuance();

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const compilerOptions = {
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  target: 'ES2022',
  strict: true,
  ignoreDeprecations: '6.0',
};

async function setup(
  files: Record<string, string>,
  configs = ['tsconfig.json'],
  discovery: 'closed' | 'open' = 'closed',
  compiler: typeof ts = ts,
  effectiveOptions: ts.CompilerOptions = {},
) {
  const fixture = await createSemanticRepairFixture(files);
  cleanups.push(fixture.cleanup);
  const parsed = fixture.parse();
  Object.assign(parsed.options, effectiveOptions);
  const coverage = collectSourceConfigCoverage({
    universe: {
      id: 'activated-fixture',
      revision: '1',
      inputVersion: '1',
      selectionEvidenceId: 'explicit-fixture-selection',
      scopeFingerprint: 'fixture',
      sourceConfigIds: configs.map((config) => fixture.path(config)),
      discovery,
    },
    parse: (configPath) =>
      parseTypeScriptProjectConfig({ configPath, tsModule: ts }),
  });
  const project = {
    compilationObligationScope: 'generated-declaration-project-v1' as const,
    configPath: fixture.path('tsconfig.json'),
    fileNames: parsed.fileNames,
    options: parsed.options,
    projectReferences: parsed.projectReferences,
    workspaceSourceBoundary: createWorkspaceSourceBoundary(parsed.fileNames),
  };
  const context = createNativeObservationContext({
    project,
    coverage,
    epoch: '1',
    collectionId: 'pending-1',
    sourceVersion: '1',
    typescriptVersion: ts.version,
    typescriptImplementation: 'fixture-installed-typescript',
    toolchain: 'fixture-toolchain',
    authority: { phase: 'pending', baseline: 'typescript' },
  });
  return {
    fixture,
    project,
    coverage,
    adapter: new NativeObservationAdapter(
      { project, coverage, context },
      compiler,
    ),
  };
}

function config(files: string[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ compilerOptions, files, ...extra });
}

describe('compiler-owned Native Program observations', () => {
  it('creates only a locked Native Program for a healthy source leaf of a selected solution', async () => {
    const fixture = await createSemanticRepairFixture({
      'package.json': '{}',
      'limina.config.mjs': 'export default {};',
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.leaf.json' }],
      }),
      'tsconfig.leaf.json': JSON.stringify({
        compilerOptions: { ...compilerOptions, noLib: true },
        files: ['source.ts'],
      }),
      'source.ts': 'export const value = 1;',
    });
    cleanups.push(fixture.cleanup);
    const input = withFixtureGovernanceRoot({
      configPath: fixture.path('limina.config.mjs'),
      rootDir: fixture.root,
    });
    const observer = new AnalysisObserver(
      'graph dependency analysis',
      performance.now(),
    );
    observer.setRoot(fixture.root);
    const providerRun = observer.provider({}, 2, 3, 'test');
    const analysis = await runWithProfile(observer, () =>
      observer.withProviderRun(providerRun, () =>
        analyzeProjectDependencies(input, {
          artifactNamespace: createLiminaArtifactNamespace({
            generation: 0,
            rootDir: fixture.root,
          }),
        }),
      ),
    );
    observer.stop(analysis.complete);

    const profile = observer.snapshot();
    const solution = profile.projects.find(
      ({ path }) => path === 'tsconfig.json',
    );
    const leaf = profile.projects.find(
      ({ path }) => path === 'tsconfig.leaf.json',
    );
    expect(solution).toMatchObject({ entry: true, role: 'solution' });
    expect(leaf).toMatchObject({ role: 'source', executionChecker: 'tsc' });
    const contexts = profile.contexts.filter(
      (context) => context.provider === 'typescript',
    );
    expect(contexts).toEqual([
      expect.objectContaining({
        project: leaf!.id,
        providerRun,
        role: 'locked',
      }),
    ]);
    expect(
      profile.work.filter((work) => work.op === 'native-program-create'),
    ).toEqual([
      expect.objectContaining({
        scope: ['context', contexts[0]!.id],
        pass: 1,
        end: 'computed',
      }),
    ]);
  });

  it('retains uncovered declarations without claiming their uncovered implementation relation is complete', async () => {
    const { adapter } = await setup({
      'tsconfig.json': config(['main.ts'], {
        compilerOptions: { ...compilerOptions, noLib: true, types: [] },
      }),
      'main.ts': 'import "./outside.js"; export {};',
      'outside.d.ts': 'import "./hidden.js"; export {};',
      'hidden.ts': 'export {};',
    });
    expect(
      adapter.snapshot.obligations.map(summarizeCompilationObligation),
    ).toEqual(['unknown', 'not-required']);
    expect(nativeCollectionStatus(adapter.snapshot)).toMatchObject({
      execution: 'completed',
      traversal: 'complete-within-boundary',
      compilationRelations: 'undetermined',
    });
    const projection = projectNativeReferences(adapter.snapshot);
    expect(projection.relationBoundaryIds.length).toBeGreaterThan(0);
    expect(projection.relations).toHaveLength(2);
    expect(adapter.snapshot.failures).toEqual([]);
  });
  it('preserves independent selected entries when solution discovery reaches a malformed config', async () => {
    const fixture = await createSemanticRepairFixture({
      'package.json': JSON.stringify({ name: 'native-fixture', private: true }),
      'limina.config.mjs': 'export default {};',
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          { path: './tsconfig.good.json' },
          { path: './tsconfig.bad.json' },
        ],
      }),
      'tsconfig.good.json': config(['main.ts']),
      'tsconfig.bad.json': '{ "compilerOptions": ',
      'tsconfig.unselected.json': config(['main.ts']),
      'main.ts': 'import "./missing.js"; export {};',
    });
    cleanups.push(fixture.cleanup);
    const inputs = withFixtureGovernanceRoot({
      configPath: fixture.path('limina.config.mjs'),
      rootDir: fixture.root,
    });
    const workspace = await collectValidatedWorkspaceContext({
      config: inputs,
      rawPackages: [
        {
          directory: fixture.root,
          name: 'native-fixture',
          manifest: { name: 'native-fixture', private: true },
        },
      ],
    });
    const analysis = await analyzeProjectDependencies(inputs, {
      artifactNamespace: createLiminaArtifactNamespace({
        generation: 0,
        rootDir: fixture.root,
      }),
      workspaceContext: workspace,
    });
    const snapshots = analysis
      .nativeEvidence!.map(observed)
      .map((item) => item.snapshot);
    const independent = snapshots.find((item) =>
      item.requests.some((request) => request.specifier === './missing.js'),
    );
    expect(independent?.contexts).toMatchObject([
      {
        authority: { phase: 'locked' },
        inputs: {
          config: fixture.path('tsconfig.good.json'),
        },
      },
    ]);
    const coverage = independent!.coverageIndexes[0]!;
    expect(coverage.universe.discovery).toBe('open');
    expect(coverage.universe.sourceConfigIds).toHaveLength(2);
    expect(coverage.universe.sourceConfigIds).toEqual(
      expect.arrayContaining([
        fixture.path('tsconfig.good.json'),
        fixture.path('tsconfig.bad.json'),
      ]),
    );
    const failed = coverage.configurations.find(
      ({ configId }) => configId === fixture.path('tsconfig.bad.json'),
    );
    expect(failed?.state).toBe('failed');
    expect(snapshots.flatMap((value) => value.failures)).toEqual([
      expect.objectContaining({
        id: failed?.state === 'failed' ? failed.failureId : undefined,
        kind: 'config-parse',
        evidenceIds: [fixture.path('tsconfig.bad.json')],
        affected: { kind: 'universe', universeId: coverage.universe.id },
      }),
    ]);
    expect(analysis.outcome).toMatchObject({
      execution: 'partial',
      traversal: 'incomplete',
      governance: { state: 'unavailable' },
      buildAdmission: { state: 'unavailable' },
    });
  });

  it('retains an independent explicit checker conflict beside a malformed selected config', async () => {
    const fixture = await createSemanticRepairFixture({
      'package.json': JSON.stringify({ name: 'native-fixture', private: true }),
      'limina.config.mjs': 'export default {};',
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          { path: './good/tsconfig.json' },
          { path: './tsconfig.bad.json' },
        ],
      }),
      'good/tsconfig.json': config(['main.ts']),
      'tsconfig.bad.json': '{ "compilerOptions": ',
      'good/main.ts': 'import "./missing.js"; export {};',
    });
    cleanups.push(fixture.cleanup);
    const inputs = withFixtureGovernanceRoot({
      configPath: fixture.path('limina.config.mjs'),
      rootDir: fixture.root,
      scope: {
        checkers: {
          tsc: { include: ['good/tsconfig.json'] },
          tsgo: { include: ['good/tsconfig.json'] },
        },
      },
    });
    const workspace = await collectValidatedWorkspaceContext({
      config: inputs,
      rawPackages: [
        {
          directory: fixture.root,
          name: 'native-fixture',
          manifest: { name: 'native-fixture', private: true },
        },
      ],
    });
    const analysis = await analyzeProjectDependencies(inputs, {
      artifactNamespace: createLiminaArtifactNamespace({
        generation: 0,
        rootDir: fixture.root,
      }),
      workspaceContext: workspace,
    });
    expect(analysis.outcome).toMatchObject({
      execution: 'partial',
      traversal: 'incomplete',
      governance: { state: 'violations' },
      buildAdmission: { state: 'denied' },
    });
    expect(
      analysis.nativeEvidence
        ?.map(observed)
        .flatMap((item) => item.snapshot.failures)
        .filter(
          (failure) =>
            failure.kind === 'config-parse' &&
            failure.detail.includes('TS1109') &&
            failure.evidenceIds.includes(fixture.path('tsconfig.bad.json')),
        ),
    ).toHaveLength(1);
    expect(analysis.outcome!.governance.diagnostics.join('\n')).toContain(
      'Checker ownership conflict',
    );
    const observation = analysis.nativeEvidence
      ?.map(observed)
      .map(({ snapshot }) => snapshot)
      .find((snapshot) =>
        snapshot.requests.some(
          (request) => request.specifier === './missing.js',
        ),
      );
    expect(observation?.contexts).toMatchObject([
      {
        authority: { phase: 'locked' },
        inputs: {
          config: fixture.path('good/tsconfig.json'),
        },
      },
    ]);
  });

  it('records raw leaf references before governance without granting the referenced config source ownership', async () => {
    const fixture = await createSemanticRepairFixture({
      'package.json': JSON.stringify({ name: 'native-fixture', private: true }),
      'limina.config.mjs': 'export default {};',
      'tsconfig.json': config(['main.ts'], {
        references: [{ path: './tsconfig.dep.json' }],
      }),
      'tsconfig.dep.json': config(['dep.ts'], {
        compilerOptions: {
          ...compilerOptions,
          composite: true,
          outDir: './dist',
        },
      }),
      'main.ts': 'import {value} from "./dep.js"; export {value};',
      'dep.ts': 'export const value=1;',
    });
    cleanups.push(fixture.cleanup);
    const inputs = withFixtureGovernanceRoot({
      configPath: fixture.path('limina.config.mjs'),
      rootDir: fixture.root,
    });
    const workspace = await collectValidatedWorkspaceContext({
      config: inputs,
      rawPackages: [
        {
          directory: fixture.root,
          name: 'native-fixture',
          manifest: { name: 'native-fixture', private: true },
        },
      ],
    });
    const analysis = await analyzeProjectDependencies(inputs, {
      artifactNamespace: createLiminaArtifactNamespace({
        generation: 0,
        rootDir: fixture.root,
      }),
      workspaceContext: workspace,
    });
    const evidence = analysis
      .nativeEvidence!.map(observed)
      .map((item) => item.snapshot)
      .find((snapshot) =>
        snapshot.contexts.some(
          (context) =>
            context.authority.phase === 'locked' &&
            context.inputs.config === fixture.path('tsconfig.json'),
        ),
      )!;
    expect(evidence.run).toBe('completed');
    expect(evidence.failures).toEqual([]);
    expect(evidence.coverageIndexes[0]!.universe.sourceConfigIds).toEqual([
      fixture.path('tsconfig.json'),
    ]);
    expect(evidence.relations).toContainEqual(
      expect.objectContaining({
        kind: 'explicit-reference',
        targetConfigId: fixture.path('tsconfig.dep.json'),
      }),
    );
  });

  it('retains JS compiler require and repeated imports without adopting TS runtime require', async () => {
    const { adapter, fixture } = await setup({
      'tsconfig.json': config(['main.ts', 'script.js'], {
        compilerOptions: { ...compilerOptions, allowJs: true },
      }),
      'main.ts':
        'import "./dep.js"; import "./dep.js"; require("./runtime.js");',
      'script.js': 'function f(require) { require("./shadow.js"); }',
      'dep.ts': 'import "./transitive.js"; export {};',
      'runtime.ts': 'export {};',
      'shadow.js': 'module.exports = 1;',
      'transitive.ts': 'export {};',
    });
    expect(adapter.modules.map((item) => item.literal.text)).toEqual([
      './dep.js',
      './dep.js',
      './shadow.js',
    ]);
    expect(new Set(adapter.modules.map((item) => item.requestId)).size).toBe(3);
    expect(
      adapter.program.getSourceFile(fixture.path('dep.ts')),
    ).toBeUndefined();
    expect(
      adapter.snapshot.resolutions.some(
        (resolution) =>
          resolution.target?.lexicalPath === fixture.path('dep.ts'),
      ),
    ).toBe(true);
    expect(
      adapter.snapshot.requests.some(
        (request) => request.specifier === './transitive.js',
      ),
    ).toBe(false);
    const context = new NativeDependencyContext(adapter.options);
    expect(
      context
        .getImportRecords(fixture.path('main.ts'))
        .map((record) => record.kind),
    ).toEqual(['static', 'static']);
    const records = context.getImportRecords(fixture.path('script.js'));
    expect(records.map((record) => record.kind)).toEqual(['commonjs']);
    expect(
      context.getDependencyFact(records[0]!).resolution.target
        ?.resolvedFileName,
    ).toBe(fixture.path('shadow.js'));
    expect(context.getImportRecords(fixture.path('dep.ts'))).toEqual([]);
  });

  it.each([
    { discovery: 'closed', owners: 0, expanded: true, state: 'uncovered' },
    { discovery: 'open', owners: 1, expanded: false, state: 'unavailable' },
    { discovery: 'closed', owners: 1, expanded: false, state: 'unique' },
    { discovery: 'open', owners: 2, expanded: false, state: 'ambiguous' },
  ] as const)(
    'enforces the physical declaration frontier: $state',
    async ({ discovery, owners, expanded, state }) => {
      const configs = [
        'tsconfig.json',
        ...['env-a.json', 'env-b.json'].slice(0, owners),
      ];
      const { adapter, fixture } = await setup(
        {
          'tsconfig.json': config(['main.ts']),
          'main.ts': 'import "./env.js"; export {};',
          'env.d.ts': 'import "./next.js"; export {};',
          'next.ts': 'export {};',
          'env-a.json': config(['env.d.ts']),
          'env-b.json': config(['env.d.ts']),
        },
        configs,
        discovery,
      );
      const attempt = adapter.frontier.attempts.find(
        (value) => value.file.lexicalPath === fixture.path('env.d.ts'),
      );
      expect(attempt?.coverage.state).toBe(state);
      expect(
        adapter.program.getSourceFile(fixture.path('env.d.ts')) !== undefined,
      ).toBe(expanded);
      expect(
        adapter.snapshot.requests.some(
          (request) => request.specifier === './next.js',
        ),
      ).toBe(expanded);
      // Full Program is an independent test Oracle, never a production fallback.
      const oracle = ts.createProgram(
        [fixture.path('main.ts')],
        adapter.program.getCompilerOptions(),
      );
      expect(oracle.getSourceFile(fixture.path('env.d.ts'))).toBeDefined();
    },
  );

  it('preserves actual reference config parsing without admitting reference implementation roots', async () => {
    const { adapter, fixture } = await setup(
      {
        'tsconfig.json': config(['main.ts'], {
          references: [{ path: './dep.json' }],
        }),
        'main.ts': 'import "./dep.js"; export {};',
        'dep.json': config(['dep.ts'], {
          compilerOptions: {
            ...compilerOptions,
            composite: true,
            outDir: './out',
          },
        }),
        'dep.ts': 'import "./nested.js"; export {};',
        'nested.ts': 'export {};',
      },
      ['tsconfig.json', 'dep.json'],
    );
    expect(adapter.configReads).toContain(fixture.path('dep.json'));
    expect(adapter.program.getProjectReferences()).toEqual(
      adapter.options.project.projectReferences,
    );
    expect(adapter.snapshot.relations).toContainEqual(
      expect.objectContaining({
        kind: 'explicit-reference',
        targetConfigId: fixture.path('dep.json'),
      }),
    );
    expect(
      adapter.program.getResolvedProjectReferences()?.[0]?.commandLine
        .fileNames,
    ).toContain(fixture.path('dep.ts'));
    expect(
      adapter.program.getSourceFile(fixture.path('dep.ts')),
    ).toBeUndefined();
    expect(
      adapter.snapshot.requests.some(
        (request) => request.specifier === './nested.js',
      ),
    ).toBe(false);
  });

  it('collects own ambient fast paths omitted by resolution callbacks', async () => {
    const { adapter } = await setup({
      'tsconfig.json': config(['ambient.d.ts']),
      'ambient.d.ts':
        'declare module "self" { import { A } from "self"; export interface A {} }',
    });
    expect(
      adapter.snapshot.requests.filter(
        (request) => request.specifier === 'self',
      ),
    ).toHaveLength(1);
    expect(
      adapter.snapshot.resolutions.some(
        (resolution) => resolution.state === 'ambient',
      ),
    ).toBe(true);
  });

  it('retains configured declaration inputs and their requests without loading external implementations', async () => {
    const { adapter, fixture } = await setup({
      'tsconfig.json': config(['main.ts'], {
        compilerOptions: {
          ...compilerOptions,
          types: ['./env'],
          lib: ['ES2022'],
        },
      }),
      'main.ts': 'export {};',
      'env.d.ts': 'import "./hidden.js"; export {};',
      'hidden.ts': 'export {};',
    });
    const type = adapter.snapshot.requests.find(
      (request) => request.specifier === './env',
    );
    expect(type?.entry).toEqual({
      kind: 'config',
      configId: fixture.path('tsconfig.json'),
      field: 'types[0]',
    });
    expect(
      adapter.snapshot.requests.some(
        (request) => request.channel === 'library',
      ),
    ).toBe(true);
    expect(adapter.program.getCompilerOptions().lib).toEqual([
      'lib.es2022.d.ts',
    ]);
    expect(adapter.program.getCompilerOptions().types).toEqual(['./env']);
    const typeObligation = adapter.snapshot.obligations.find((item) =>
      item.requestIds.includes(type!.id),
    )!;
    expect(summarizeCompilationObligation(typeObligation)).toBe('not-required');
    expect(
      adapter.program
        .getSourceFiles()
        .filter((file) => !adapter.program.isSourceFileDefaultLibrary(file))
        .map((file) => file.fileName),
    ).toEqual([fixture.path('main.ts'), fixture.path('env.d.ts')]);
    expect(
      adapter.snapshot.requests.some(
        (request) => request.specifier === './hidden.js',
      ),
    ).toBe(true);
  });

  it('loads a transitive declaration chain with references in at most two Programs', async () => {
    const observer = new AnalysisObserver('Native closure', performance.now());
    const { adapter, fixture } = await runWithProfile(observer, () =>
      setup({
        'tsconfig.json': config(['main.ts'], {
          compilerOptions: {
            ...compilerOptions,
            noLib: true,
            types: ['./env'],
          },
          references: [{ path: './provider.json' }],
        }),
        'main.ts': 'export {};',
        'env.d.ts': '/// <reference path="./first.d.ts" />\nexport {};',
        'first.d.ts': 'import "./second.js"; export {};',
        'second.d.ts': '/// <reference path="./last.d.ts" />\nexport {};',
        'last.d.ts': 'export {};',
        'provider.json': config(['provider.ts'], {
          compilerOptions: { ...compilerOptions, composite: true, noLib: true },
        }),
        'provider.ts': 'export {};',
      }),
    );
    observer.stop(true);

    expect(
      adapter.program.getResolvedProjectReferences()?.[0]?.commandLine
        .fileNames,
    ).toEqual([fixture.path('provider.ts')]);
    expect(
      new Set(adapter.program.getSourceFiles().map((file) => file.fileName)),
    ).toEqual(
      new Set(
        ['main.ts', 'env.d.ts', 'first.d.ts', 'second.d.ts', 'last.d.ts'].map(
          (file) => fixture.path(file),
        ),
      ),
    );
    expect(adapter.snapshot.failures).toEqual([]);
    expect(
      new Set(
        adapter.snapshot.resolutions.map((item) => item.target?.lexicalPath),
      ),
    ).toEqual(
      new Set(
        ['env.d.ts', 'first.d.ts', 'second.d.ts', 'last.d.ts'].map((file) =>
          fixture.path(file),
        ),
      ),
    );
    const passes = observer
      .snapshot()
      .work.filter(
        ({ op, end }) => op === 'native-program-create' && end === 'computed',
      );
    expect(passes.length).toBeGreaterThan(0);
    expect(passes.length).toBeLessThanOrEqual(2);
  });

  it('rejects a changed compiler mapping before publishing the next bounded pass', async () => {
    const referenceOptions = {
      ...compilerOptions,
      composite: true,
      noLib: true,
      outDir: './out',
    };
    const parsedMembers: (readonly string[])[] = [];
    const createProgram: typeof ts.createProgram = (
      ...arguments_: unknown[]
    ) => {
      const program = Reflect.apply(
        ts.createProgram,
        ts,
        arguments_,
      ) as ts.Program;
      const reference = program.getResolvedProjectReferences()?.[0];
      if (reference !== undefined) {
        parsedMembers.push(reference.commandLine.fileNames);
        if (parsedMembers.length === 1)
          writeFileSync(
            reference.sourceFile.fileName,
            config(['value.ts'], { compilerOptions: referenceOptions }),
          );
      }
      return program;
    };

    await expect(
      setup(
        {
          'tsconfig.json': config(['main.ts'], {
            compilerOptions: { ...compilerOptions, noLib: true, types: [] },
            references: [{ path: './provider.json' }],
          }),
          'main.ts': '/// <reference path="./value.ts" />\nexport {};',
          'provider.json': config(['provider.ts'], {
            compilerOptions: referenceOptions,
          }),
          'provider.ts': 'export {};',
          'value.ts': 'export {};',
          'out/value.d.ts': 'export {};',
        },
        ['tsconfig.json'],
        'closed',
        { ...ts, createProgram },
      ),
    ).rejects.toMatchObject({ kind: 'input-drift' });
    expect(parsedMembers).toEqual([
      [expect.stringMatching(/\/provider\.ts$/)],
      [expect.stringMatching(/\/value\.ts$/)],
    ]);
  });

  it('retains implicit JSX and helper compiler requests with explicit synthetic provenance', async () => {
    const { adapter } = await setup({
      'tsconfig.json': config(['main.tsx'], {
        compilerOptions: {
          ...compilerOptions,
          jsx: 'react-jsx',
          importHelpers: true,
        },
      }),
      'main.tsx': 'export const element = <div />;',
    });
    const implicit = adapter.snapshot.requests.filter(
      (request) => request.channel === 'implicit',
    );
    expect(implicit.map((request) => request.specifier)).toEqual([
      'tslib',
      'react/jsx-runtime',
    ]);
    expect(implicit.every((request) => request.entry.kind === 'compiler')).toBe(
      true,
    );
  });

  it('keeps noResolve module observations while proving that no implementation was attempted', async () => {
    const { adapter, fixture } = await setup({
      'tsconfig.json': config(['main.ts'], {
        compilerOptions: { ...compilerOptions, noResolve: true },
      }),
      'main.ts': 'import "./dep.js"; export {};',
      'dep.ts': 'export const value = 1;',
    });
    const result = adapter.snapshot.resolutions.find(
      (resolution) => resolution.target?.lexicalPath === fixture.path('dep.ts'),
    );
    expect(result?.state).toBe('resolved');
    expect(result?.compilerLoad).toBe('not-observed');
    expect(
      adapter.frontier.attempts.some(
        (attempt) => attempt.file.lexicalPath === fixture.path('dep.ts'),
      ),
    ).toBe(false);
  });

  it('does not prove declaration uniqueness when another selected config fails parsing', async () => {
    const { adapter, fixture } = await setup(
      {
        'tsconfig.json': config(['main.ts']),
        'main.ts': 'import "./env.js"; export {};',
        'env.d.ts': 'import "./hidden.js"; export {};',
        'hidden.ts': 'export {};',
        'good.json': config(['env.d.ts']),
        'broken.json':
          '{"extends":"./missing-config.json","files":["other.ts"]}',
      },
      ['tsconfig.json', 'good.json', 'broken.json'],
    );
    const attempt = adapter.frontier.attempts.find(
      (entry) => entry.file.lexicalPath === fixture.path('env.d.ts'),
    );
    expect(attempt?.coverage.members).toHaveLength(1);
    expect(attempt?.coverage.state).toBe('unavailable');
    expect(
      adapter.program.getSourceFile(fixture.path('env.d.ts')),
    ).toBeUndefined();
  });

  it('rejects stale context inputs instead of relabeling observations', async () => {
    const { adapter, project, coverage } = await setup({
      'tsconfig.json': config(['main.ts']),
      'main.ts': 'export {};',
    });
    expect(
      () =>
        new NativeObservationAdapter({
          context: adapter.options.context,
          coverage,
          project: {
            ...project,
            options: { ...project.options, noResolve: true },
          },
        }),
    ).toThrow('context input drift');
    expect(
      () =>
        new NativeObservationAdapter(adapter.options, {
          ...ts,
          version: '6.1.0',
        }),
    ).toThrow('unavailable for TypeScript 6.1.0');
  });

  it('revokes resolved-only target identity when replacement happens before evidence publication', async () => {
    const { adapter, fixture } = await setup({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { ...compilerOptions, noResolve: true },
        files: ['main.ts'],
      }),
      'main.ts': 'import "./foreign.js";',
      'foreign.ts': 'export {};',
      'replacement.ts': 'export {};',
    });
    expect(
      adapter.program.getSourceFile(fixture.path('foreign.ts')),
    ).toBeUndefined();
    const compiler = {
      ...ts,
      createProgram: ((...arguments_: Parameters<typeof ts.createProgram>) => {
        const program = ts.createProgram(...arguments_);
        renameSync(fixture.path('replacement.ts'), fixture.path('foreign.ts'));
        return program;
      }) as typeof ts.createProgram,
    };
    expect(
      () => new NativeObservationAdapter(adapter.options, compiler),
    ).toThrow('Native source identity drift');
  });

  it('proves current project root membership for all selected requests in a partial Program', async () => {
    const { adapter, fixture } = await setup(
      {
        'package.json': JSON.stringify({
          name: 'local-types',
          type: 'commonjs',
          types: './env/helper.ts',
        }),
        'tsconfig.json': config(
          ['src/main.ts', 'env/helper.ts', 'src/clean.ts'],
          {
            compilerOptions: {
              ...compilerOptions,
              noLib: true,
              types: ['./'],
              composite: true,
            },
          },
        ),
        'src/main.ts': [
          '/// <reference path="../env/helper.ts" />',
          '/// <reference types="../" />',
          'export { helper } from "../env/helper.js";',
          'declare module "../env/helper.js" {}',
          'export { foreign } from "../foreign.js";',
        ].join('\n'),
        'env/helper.ts': 'export const helper = 1;',
        'src/clean.ts': 'import "./clean-only.js";',
        'other.json': config(['foreign.ts']),
        'foreign.ts': 'export const foreign = 2;',
      },
      ['tsconfig.json', 'other.json'],
    );
    const main = fixture.path('src/main.ts');
    const helper = fixture.path('env/helper.ts');
    const partial = new NativeObservationAdapter({
      ...adapter.options,
      observationRootNames: [main],
    });
    expect(partial.program.getRootFileNames()).toEqual([main]);
    expect(
      new Set(partial.program.getSourceFiles().map((file) => file.fileName)),
    ).toEqual(new Set([main, helper]));
    const { requests, resolutions, obligations, completeness, failures } =
      partial.snapshot;
    expect(failures).toEqual([]);
    expect(
      completeness
        .filter((entry) => entry.channel === 'implicit')
        .map(({ entryId, state }) => [entryId, state]),
    ).toEqual([[main, 'observed']]);
    expect(requests.map((request) => request.specifier)).not.toContain(
      './clean-only.js',
    );
    const helperRequests = requests.filter((request) =>
      resolutions.some(
        (resolution) =>
          resolution.requestId === request.id &&
          resolution.target?.lexicalPath === helper &&
          resolution.compilerLoad === 'loaded',
      ),
    );
    expect(helperRequests).toHaveLength(5);
    const helperProofs = helperRequests.map((request) => {
      const existence = obligations.find((item) =>
        item.requestIds.includes(request.id),
      )?.existence;
      return [
        request.channel,
        request.entry.kind,
        existence?.state,
        existence?.state === 'absent' && existence.proof.ruleOrObservation,
      ];
    });
    expect(helperProofs).toEqual(
      expect.arrayContaining([
        [
          'path-directive',
          'source',
          'absent',
          'consumer-root-has-no-cross-unit-obligation',
        ],
        ['type-directive', 'source', 'absent', 'type-input-is-consumer-root'],
        ['type-directive', 'config', 'absent', 'type-input-is-consumer-root'],
        [
          'module',
          'source',
          'absent',
          'consumer-root-has-no-cross-unit-obligation',
        ],
        [
          'module',
          'source',
          'absent',
          'compiler-augmentation-does-not-add-input',
        ],
      ]),
    );
    const foreign = requests.find(
      (request) => request.specifier === '../foreign.js',
    )!;
    expect(
      obligations.find((item) => item.requestIds.includes(foreign.id))
        ?.existence.state,
    ).toBe('present');
    expect(
      resolutions.find((item) => item.requestId === foreign.id)?.compilerLoad,
    ).toBe('attempted');
  });

  it('requires an observed entry or request before loading a declaration fallback', async () => {
    const options = { ...compilerOptions, noLib: true, types: [] };
    const { adapter, fixture } = await setup(
      {
        'tsconfig.json': config(['main.ts', 'value.d.ts'], {
          compilerOptions: options,
        }),
        'main.ts': '/// <reference path="./value" />\nexport {};',
        'value.d.ts': 'import "./fallback-only.js";',
        'other.json': config(['value.ts'], { compilerOptions: options }),
        'value.ts': 'export const value = 1;',
      },
      ['tsconfig.json', 'other.json'],
    );
    const main = fixture.path('main.ts');
    const fallback = fixture.path('value.d.ts');
    expect(adapter.program.getSourceFile(fallback)).toBeDefined();
    const partial = new NativeObservationAdapter({
      ...adapter.options,
      observationRootNames: [main],
    });
    expect(partial.program.getRootFileNames()).toEqual([main]);
    expect(partial.program.getSourceFile(fallback)).toBeUndefined();
    expect(partial.snapshot.requests.map((item) => item.specifier)).toEqual([
      './value',
    ]);
    expect(partial.snapshot.resolutions).toMatchObject([
      {
        target: { lexicalPath: fixture.path('value.ts') },
        compilerLoad: 'attempted',
        pathSelection: { state: 'selected' },
      },
    ]);
    expect(partial.snapshot.obligations).toMatchObject([
      { existence: { state: 'present' } },
    ]);
  });

  it('checks selected entries against canonical project roots and scopes missing-root evidence', async () => {
    const { adapter, fixture } = await setup(
      {
        'tsconfig.json': config(['src/main.ts', 'missing.ts'], {
          compilerOptions: { ...compilerOptions, noLib: true, types: [] },
        }),
        'src/main.ts': 'export {};',
        'other.json': config(['foreign.ts']),
        'foreign.ts': 'export {};',
      },
      ['tsconfig.json', 'other.json'],
    );
    const alternate = `${fixture.path('src')}/../src/main.ts`;
    const loaded = new NativeObservationAdapter({
      ...adapter.options,
      observationRootNames: [alternate],
    });
    expect(loaded.program.getRootFileNames()).toEqual([alternate]);
    expect(
      loaded.program.getSourceFile(fixture.path('src/main.ts')),
    ).toBeDefined();
    expect(loaded.snapshot.failures).toEqual([]);
    const missing = new NativeObservationAdapter({
      ...adapter.options,
      observationRootNames: [fixture.path('missing.ts')],
    });
    expect(
      missing.snapshot.failures.map(({ evidenceIds }) => evidenceIds),
    ).toEqual([[fixture.path('missing.ts')]]);
    expect(
      () =>
        new NativeObservationAdapter({
          ...adapter.options,
          observationRootNames: [fixture.path('foreign.ts')],
        }),
    ).toThrow(NativeObservationError);
  });

  it('keeps unreadable roots unavailable instead of publishing a complete empty graph', async () => {
    const { adapter } = await setup({
      'tsconfig.json': config(['absent.ts']),
    });
    expect(adapter.snapshot.run).toBe('unavailable');
    expect(adapter.snapshot.failures).toHaveLength(1);
    expect(adapter.program.getSourceFiles()).toHaveLength(0);
  });

  it('invalidates the coverage epoch for configuration, membership and physical identity changes', async () => {
    const { fixture } = await setup({
      'tsconfig.json': config(['main.ts']),
      'main.ts': 'export {};',
      'replacement.ts': 'export {};',
    });
    const observe = (basis: string, files = [fixture.path('main.ts')]) => {
      const discovery = new SourceConfigDiscovery(
        [fixture.path('tsconfig.json')],
        'same-cache-generation',
      );
      discovery.parsed(fixture.path('tsconfig.json'), files, {
        isSolution: false,
        basis,
      });
      discovery.close();
      return discovery.snapshot();
    };
    const initial = observe('config-1');
    expect(observe('config-1')).toEqual(initial);
    expect(observe('config-2').inputVersion).not.toBe(initial.inputVersion);
    expect(observe('config-1', []).inputVersion).not.toBe(initial.inputVersion);
    await rename(fixture.path('replacement.ts'), fixture.path('main.ts'));
    expect(observe('config-1').inputVersion).not.toBe(initial.inputVersion);
  });

  it('completes bounded traversal while retaining unresolved and unknown compilation relations', async () => {
    const { adapter } = await setup({
      'tsconfig.json': config(['main.ts']),
      'main.ts': 'import "./missing.js"; import "./dep.js";',
      'dep.ts': 'export {};',
    });
    const status = nativeCollectionStatus(adapter.snapshot);
    expect(status.execution).toBe('completed');
    expect(status.traversal).toBe('complete-within-boundary');
    expect(status.compilationRelations).toBe('undetermined');
    expect(adapter.snapshot.failures).toEqual([]);
    const projection = projectNativeReferences(adapter.snapshot);
    expect(projection.relations).toHaveLength(adapter.snapshot.requests.length);
    expect(projection.unresolvedObligationIds).toHaveLength(1);
    expect(projection.relations.map((relation) => relation.summary)).toContain(
      'not-required',
    );
    expect(
      adapter.snapshot.resolutions.map((resolution) => resolution.state),
    ).toContain('unresolved');
    expect(adapter.snapshot.completeness).toContainEqual(
      expect.objectContaining({
        state: 'proven-stop',
        stopReason: 'unresolved',
      }),
    );
  });

  it('restores a bounded context without a Program and invalidates a formerly missing target', async () => {
    const { project, coverage, fixture } = await setup({
      'tsconfig.json': config(['main.ts']),
      'main.ts': 'import "./late.js"; export {};',
    });
    const input = {
      ...project,
      admissionMode: 'coverage-bounded' as const,
      analysisBinding: { phase: 'locked' as const, checker: 'tsc' },
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        project.fileNames,
        undefined,
        coverage,
      ),
    };
    const first = new NativeAnalysisCache(
      'bounded-fixture',
      undefined,
      'config-1',
    );
    const cold = createNativeDependencyContext(input, first);
    const snapshot = parseAnalysisSnapshot(
      first.snapshot(),
      'bounded-fixture',
      'config-1',
    );
    expect(snapshot).toBeDefined();
    expect(snapshot!.header.schema).toBe(ANALYSIS_SCHEMA);
    const warm = new NativeAnalysisCache(
      'bounded-fixture',
      snapshot,
      'config-1',
    );
    const restored = warm.restoreContext(input);
    expect(restored).toBeDefined();
    expect(restored!.nativeEvidence).toEqual(cold.nativeEvidence);
    expect(warm.metrics.semanticPrograms).toBe(0);
    expect(warm.metrics.restoredContexts).toBe(1);
    const foreignFacts = structuredClone(snapshot!);
    const [importerId, importer] = Object.entries(foreignFacts.importers).find(
      ([, row]) => row.filePath === fixture.path('main.ts'),
    )!;
    const factId = occurrenceKey(
      importer.occurrences.find((row) => row.specifier === './late.js')!,
    );
    importer.facts[factId] = {
      ...importer.facts[factId]!,
      nativeEvidence: {
        ...importer.facts[factId]!.nativeEvidence!,
        requestId: 'absent-request',
      },
    };
    expect(
      parseAnalysisSnapshot(foreignFacts, 'bounded-fixture', 'config-1'),
    ).toBeUndefined();
    const forgedRequirement = structuredClone(snapshot!);
    const forgedImporter = forgedRequirement.importers[importerId]!;
    forgedImporter.facts[factId]!.referenceRequirement = {
      kind: 'compiler-membership',
      targetFileName: fixture.path('late.ts'),
    };
    expect(
      parseAnalysisSnapshot(forgedRequirement, 'bounded-fixture', 'config-1'),
    ).toBeUndefined();
    const relabeled = structuredClone(snapshot!);
    const context = Object.values(relabeled.contexts)[0]!;
    context.project.analysisBinding = { phase: 'pending', checker: 'tsc' };
    expect(
      parseAnalysisSnapshot(relabeled, 'bounded-fixture', 'config-1'),
    ).toBeUndefined();
    expect(
      parseAnalysisSnapshot(
        {
          ...snapshot,
          header: { ...snapshot!.header, schema: 8 },
        },
        'bounded-fixture',
        'config-1',
      ),
    ).toBeUndefined();
    await writeFile(fixture.path('late.ts'), 'export {};');
    const changed = new NativeAnalysisCache(
      'bounded-fixture',
      snapshot,
      'config-1',
    );
    expect(changed.restoreContext(input)).toBeUndefined();
  });

  it('restores neutral syntax independently of Native request kinds and rejects erased syntax', async () => {
    const { project, coverage, fixture } = await setup({
      'tsconfig.json': config(['main.ts', 'dep.ts']),
      'main.ts':
        'import type { T } from "./dep.js";\nimport { value } from "./dep.js";\nconst other = require("./dep.js");\nexport { value };',
      'dep.ts': 'export type T = string; export const value = 1;',
    });
    const input = {
      ...project,
      admissionMode: 'coverage-bounded' as const,
      analysisBinding: { phase: 'locked' as const, checker: 'tsc' },
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        project.fileNames,
        undefined,
        coverage,
      ),
    };
    const first = new NativeAnalysisCache(
      'syntax-fixture',
      undefined,
      'config-1',
    );
    createNativeDependencyContext(input, first);
    const snapshot = parseAnalysisSnapshot(
      first.snapshot(),
      'syntax-fixture',
      'config-1',
    );
    expect(snapshot).toBeDefined();
    const warm = new NativeAnalysisCache(
      'syntax-fixture',
      snapshot,
      'config-1',
    );
    expect(warm.restoreContext(input)).toBeDefined();
    expect(
      warm.readSourceSyntax(fixture.path('main.ts'))?.map((record) => ({
        kind: record.kind,
        specifier: record.specifier,
        line: record.line,
        ordinal: record.locator.occurrence,
      })),
    ).toEqual([
      { kind: 'import-type', specifier: './dep.js', line: 1, ordinal: 0 },
      { kind: 'static', specifier: './dep.js', line: 2, ordinal: 0 },
      { kind: 'commonjs', specifier: './dep.js', line: 3, ordinal: 0 },
    ]);
    expect(warm.metrics.semanticPrograms).toBe(0);
    const erased = structuredClone(snapshot!);
    erased.files[fixture.path('main.ts')]!.requests = [];
    expect(
      parseAnalysisSnapshot(erased, 'syntax-fixture', 'config-1'),
    ).toBeUndefined();
    warm.files[fixture.path('main.ts')]!.requests = [];
    expect(warm.readSourceSyntax(fixture.path('main.ts'))).toBeUndefined();
  });

  it('retains independent context evidence after an input transaction fails', async () => {
    const failed = await setup({
      'tsconfig.json': config(['main.ts']),
      'main.ts': 'import "./invalid-context.js";',
    });
    const healthy = await setup({
      'tsconfig.json': config(['main.ts']),
      'main.ts': 'import "./covered.js";',
      'covered.ts': 'export {};',
    });
    const evidence = collectNativeEvidence([
      {
        ...failed.adapter.options,
        project: {
          ...failed.project,
          options: { ...failed.project.options, noResolve: true },
        },
      },
      healthy.adapter.options,
    ]);
    expect(evidence.failures).toEqual([
      expect.objectContaining({
        kind: 'input-drift',
        affected: {
          kind: 'contexts',
          contextIds: [failed.adapter.options.context.id],
        },
      }),
    ]);
    expect(evidence.requests.map((request) => request.specifier)).toContain(
      './covered.js',
    );
    expect(evidence.requests.map((request) => request.specifier)).not.toContain(
      './invalid-context.js',
    );
    expect(nativeCollectionStatus(evidence)).toMatchObject({
      execution: 'partial',
      traversal: 'incomplete',
      compilationRelations: 'undetermined',
    });
    expect(projectNativeReferences(evidence).completeness).toBe('undetermined');
  });

  it('preserves shared declaration provenance through both incoming entries', async () => {
    const { adapter, fixture } = await setup({
      'tsconfig.json': config(['first.ts', 'second.ts', 'env.d.ts']),
      'first.ts': 'import "./env.js";',
      'second.ts': 'import "./env.js";',
      'env.d.ts': 'import "./end.js";',
      'end.ts': 'export {};',
    });
    const request = adapter.snapshot.requests.find(
      (entry) => entry.specifier === './end.js',
    )!;
    const link = adapter.snapshot.traversal.find(
      (entry) => entry.requestId === request.id,
    )!;
    expect(link.parentRequestIds).toHaveLength(2);
    expect(link.rootFileNames).toEqual([fixture.path('env.d.ts')]);
    expect(new Set(link.parentRequestIds)).toEqual(
      new Set(
        adapter.snapshot.requests
          .filter((entry) => entry.specifier === './env.js')
          .map((entry) => entry.id),
      ),
    );
  });

  it('keeps unknown path obligations and projects only the compiler bounded closure', async () => {
    const { adapter, project, fixture } = await setup({
      'tsconfig.json': config(['main.ts', 'env.d.ts']),
      'main.ts':
        '/// <reference path="./foreign.ts" />\nimport "./env.js"; import "./outside.js";',
      'env.d.ts': 'import "./inside.js";',
      'inside.ts': 'export {};',
      'outside.d.ts': 'import "./never.js";',
      'never.ts': 'export {};',
      'foreign.ts': 'export {};',
    });
    const context = new NativeDependencyContext(adapter.options);
    const projection = projectNativeDeclarationClosure(context, project);
    expect(projection.records.map((item) => item.specifier)).toContain(
      './inside.js',
    );
    expect(projection.records.map((item) => item.specifier)).toContain(
      './never.js',
    );
    expect(projection.incomplete).toEqual([]);
    const request = adapter.snapshot.requests.find(
      (item) => item.channel === 'path-directive',
    )!;
    const obligation = adapter.snapshot.obligations.find((item) =>
      item.requestIds.includes(request.id),
    )!;
    expect(summarizeCompilationObligation(obligation)).toBe('unknown');
    expect(
      adapter.program.getSourceFile(fixture.path('foreign.ts')),
    ).toBeUndefined();
    expect(nativeCollectionStatus(adapter.snapshot).execution).toBe(
      'completed',
    );
  });

  it('revokes epoch and restored identity qualification when an inode is replaced with equal bytes', async () => {
    const { fixture } = await setup({
      'tsconfig.json': config(['main.ts']),
      'main.ts': 'export {};',
      'replacement.ts': 'export {};',
    });
    const epoch = new EpochInputs();
    epoch.run(() =>
      observeNativeFileIdentity(fixture.path('main.ts'), 'epoch-1'),
    );
    const saved = epoch.snapshot()!;
    expect(await new EpochInputs().validate(saved)).toBe(true);
    await rename(fixture.path('replacement.ts'), fixture.path('main.ts'));
    await expect(epoch.assertStable()).rejects.toThrow();
    expect(await new EpochInputs().validate(saved)).toBe(false);
  });

  it('collects fresh locked compiler facts without upgrading cached pending objects', async () => {
    const { project, coverage, fixture } = await setup(
      {
        'tsconfig.json': config(['main.ts']),
        'main.ts': 'import "./dep.js";',
        'dep.json': config(['dep.ts']),
        'dep.ts': 'export {};',
      },
      ['tsconfig.json', 'dep.json'],
    );
    const input = {
      ...project,
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        project.fileNames,
        undefined,
        coverage,
      ),
    };
    const pending = createNativeDependencyContext({
      ...input,
      analysisBinding: { phase: 'pending', checker: 'tsc' },
    });
    const bytes = JSON.stringify(pending.nativeEvidence);
    const serialized = JSON.parse(bytes);
    const restored = nativeEvidenceSchema.parse(serialized);
    expect(restored).toEqual(pending.nativeEvidence);
    const locked = createNativeDependencyContext({
      ...input,
      analysisBinding: { phase: 'locked', checker: 'tsc' },
    });
    const pendingFact = pending.getDependencyFact(
      pending.getImportRecords(fixture.path('main.ts'))[0]!,
    );
    const lockedFact = locked.getDependencyFact(
      locked.getImportRecords(fixture.path('main.ts'))[0]!,
    );
    expect(
      qualifiedNativeDependencyTarget(pendingFact.nativeEvidence!),
    ).toBeNull();
    expect(qualifiedNativeDependencyTarget(lockedFact.nativeEvidence!)).toBe(
      fixture.path('dep.json'),
    );
    expect(locked.nativeEvidence!.contexts[0]!.id).not.toBe(
      restored.contexts[0]!.id,
    );
    expect(locked.nativeEvidence!.contexts[0]!.collectionId).not.toBe(
      restored.contexts[0]!.collectionId,
    );
    expect(restored.contexts[0]!.authority.phase).toBe('pending');
    expect(locked.nativeEvidence!.contexts[0]!.inputs.typescriptVersion).toBe(
      '6.0.3',
    );
    expect(
      nativeEvidenceSchema.safeParse({ ...serialized, version: 1 }).success,
    ).toBe(false);
    const unscoped = createNativeDependencyContext({
      ...input,
      compilationObligationScope: undefined,
      analysisBinding: { phase: 'locked', checker: 'tsc' },
    });
    const unscopedFact = unscoped.getDependencyFact(
      unscoped.getImportRecords(fixture.path('main.ts'))[0]!,
    );
    expect(unscopedFact.nativeEvidence!.coverage!.state).toBe('unique');
    expect(
      summarizeCompilationObligation(unscopedFact.nativeEvidence!.obligation!),
    ).toBe('unknown');
    expect(
      qualifiedNativeDependencyTarget(unscopedFact.nativeEvidence!),
    ).toBeNull();
  });

  it.each([
    {
      name: 'missing reference',
      noResolve: false,
      references: [],
      expected: 'required',
      diagnostic: 6307,
    },
    {
      name: 'wrong reference',
      noResolve: false,
      references: [{ path: './other.json' }],
      expected: 'required',
      diagnostic: 6307,
    },
    {
      name: 'missing output',
      noResolve: false,
      references: [{ path: './dep.json' }],
      expected: 'already-satisfied',
      diagnostic: 6305,
    },
    {
      name: 'noResolve owner hit',
      noResolve: true,
      references: [],
      expected: 'not-required',
      diagnostic: 2307,
    },
  ])(
    'separates obligation, reference structure and output: $name',
    async ({ noResolve, references, expected, diagnostic }) => {
      const { adapter, fixture, project } = await setup(
        {
          'tsconfig.json': config(['main.ts'], {
            compilerOptions: {
              ...compilerOptions,
              composite: true,
              outDir: './out/main',
              noResolve,
            },
            references,
          }),
          'main.ts':
            'import {value} from "./dep.js"; export const output=value;',
          'dep.json': config(['dep.ts'], {
            compilerOptions: {
              ...compilerOptions,
              composite: true,
              outDir: './out/dep',
            },
          }),
          'dep.ts': 'export const value=1;',
          'other.json': config(['other.ts'], {
            compilerOptions: {
              ...compilerOptions,
              composite: true,
              outDir: './out/other',
            },
          }),
          'other.ts': 'export const other=1;',
        },
        ['tsconfig.json', 'dep.json', 'other.json'],
      );
      const obligation = adapter.snapshot.obligations[0]!;
      expect(summarizeCompilationObligation(obligation)).toBe(expected);
      expect(obligation.targetConfigId).toBe(fixture.path('dep.json'));
      if (expected === 'already-satisfied') {
        expect(obligation.structure.state).toBe('satisfied');
        expect(obligation.artifact.state).toBe('missing');
      }
      const oracle = ts.createProgram({
        rootNames: [...project.fileNames],
        options: project.options,
        projectReferences: project.projectReferences,
      });
      expect(
        ts.getPreEmitDiagnostics(oracle).map((item) => item.code),
      ).toContain(diagnostic);
    },
  );
});

describe('request-local compilation proofs and reference observations', () => {
  it.each([false, true])(
    'does not use consumer JS suppression to negate a redirected path (output=%s)',
    async (hasOutput) => {
      const { adapter } = await setup(
        {
          'tsconfig.json': config(['main.ts'], {
            compilerOptions: {
              ...compilerOptions,
              noLib: true,
              types: [],
              allowJs: true,
            },
            references: [{ path: './dep.json' }],
          }),
          'main.ts': '/// <reference path="./value.js" />\nexport {};',
          'value.js': 'export const value=1;',
          'dep.json': config(['value.js'], {
            compilerOptions: {
              ...compilerOptions,
              allowJs: true,
              composite: true,
              outDir: './out',
            },
          }),
          'output.json': config(['out/value.d.ts']),
          ...(hasOutput && {
            'out/value.d.ts': 'export declare const value=1;',
          }),
        },
        ['tsconfig.json', 'dep.json', 'output.json'],
        'closed',
        ts,
        { noEmitForJsFiles: true },
      );
      const obligation = adapter.snapshot.obligations[0]!;
      expect(obligation.existence.state).toBe('unknown');
      expect(obligation.structure.state).toBe('satisfied');
      expect(obligation.artifact.state).toBe(hasOutput ? 'unknown' : 'missing');
      expect(adapter.snapshot.run).toBe('completed');
    },
  );
  it.each(
    ['.js', '.jsx', '.mjs', '.cjs'].flatMap((extension) =>
      ['module', 'path'].flatMap((channel) =>
        [false, true].map((suppressed) => ({ extension, channel, suppressed })),
      ),
    ),
  )(
    'keeps selected $channel $extension separate from module allowJs (suppressed=$suppressed)',
    async ({ extension, channel, suppressed }) => {
      const { adapter, project, fixture } = await setup(
        {
          'tsconfig.json': config(['main.ts'], {
            compilerOptions: {
              ...compilerOptions,
              noLib: true,
              types: [],
              allowJs: false,
              noImplicitAny: false,
              jsx: 'preserve',
            },
          }),
          'main.ts':
            channel === 'path'
              ? `/// <reference path="./value${extension}" />\nexport {};`
              : `import "./value${extension}"; export {};`,
          [`value${extension}`]: 'export const value=1;',
          'dep.json': config([`value${extension}`], {
            compilerOptions: {
              ...compilerOptions,
              allowJs: true,
              jsx: 'preserve',
            },
          }),
        },
        ['tsconfig.json', 'dep.json'],
        'closed',
        ts,
        { allowNonTsExtensions: true, noEmitForJsFiles: suppressed },
      );
      const oracle = ts.createProgram({
        rootNames: [...project.fileNames],
        options: project.options,
      });
      expect(
        oracle.getSourceFile(fixture.path(`value${extension}`)) !== undefined,
      ).toBe(channel === 'path');
      expect(
        summarizeCompilationObligation(adapter.snapshot.obligations[0]!),
      ).toBe(channel === 'path' && !suppressed ? 'required' : 'not-required');
    },
  );
  it.each(
    ['ts', 'js'].flatMap((extension) =>
      [false, true].map((noResolve) => ({ extension, noResolve })),
    ),
  )(
    'keeps the importer reference context separate from target $extension structure and options (noResolve=$noResolve)',
    async ({ extension, noResolve }) => {
      const { adapter, fixture } = await setup(
        {
          'tsconfig.json': config(['main.ts', 'types.d.ts'], {
            compilerOptions: {
              ...compilerOptions,
              noLib: true,
              types: [],
              allowJs: true,
            },
            references: [{ path: './types.json' }],
          }),
          'main.ts': `/// <reference path="./types.d.ts" />\n${noResolve ? `/// <reference path="./value.${extension}" />\n` : ''}export {};`,
          'types.d.ts': 'import "./value.js"; export {};',
          'types.json': config(['types.d.ts'], {
            compilerOptions: {
              ...compilerOptions,
              allowJs: false,
              noImplicitAny: false,
              noResolve,
            },
          }),
          [`value.${extension}`]: 'export const value=1;',
          'dep.json': config([`value.${extension}`], {
            compilerOptions: { ...compilerOptions, allowJs: true },
          }),
        },
        ['tsconfig.json', 'types.json', 'dep.json'],
      );
      const request = adapter.snapshot.requests.find(
        (entry) =>
          entry.channel === 'module' && entry.specifier === './value.js',
      )!;
      const resolution = adapter.snapshot.resolutions.find(
        (entry) => entry.requestId === request.id,
      )!;
      expect(resolution.rawRedirectEvidenceIds).toContain(
        fixture.path('types.json'),
      );
      const obligation = adapter.snapshot.obligations.find((entry) =>
        entry.requestIds.includes(request.id),
      )!;
      expect(obligation.targetConfigId).toBe(fixture.path('dep.json'));
      expect(obligation.structure.state).toBe('unsatisfied');
      expect(summarizeCompilationObligation(obligation)).toBe(
        extension === 'ts' && !noResolve ? 'required' : 'not-required',
      );
      if (!noResolve) return;
      {
        const path = adapter.snapshot.requests.find(
          (entry) =>
            entry.channel === 'path-directive' &&
            entry.specifier === `./value.${extension}`,
        )!;
        const pathObligation = adapter.snapshot.obligations.find((entry) =>
          entry.requestIds.includes(path.id),
        )!;
        expect(path.id).not.toBe(request.id);
        expect(summarizeCompilationObligation(pathObligation)).toBe('required');
        expect(
          adapter.snapshot.resolutions.find(
            (entry) => entry.requestId === path.id,
          )!.target,
        ).toEqual(resolution.target);
      }
    },
  );
  it.each(
    ['.js', '.jsx', '.mjs', '.cjs'].flatMap((extension) =>
      [false, true].map((noEmitForJsFiles) => ({
        extension,
        noEmitForJsFiles,
      })),
    ),
  )(
    'qualifies selected path $extension (noEmitForJsFiles=$noEmitForJsFiles)',
    async ({ extension, noEmitForJsFiles }) => {
      const { adapter, project, fixture } = await setup(
        {
          'tsconfig.json': config(['main.ts'], {
            compilerOptions: {
              ...compilerOptions,
              noLib: true,
              types: [],
              checkJs: true,
              jsx: 'preserve',
              composite: true,
            },
          }),
          'main.ts': `/// <reference path="./value${extension}" />\nexport {};`,
          [`value${extension}`]: 'export const value=1;',
          'dep.json': config([`value${extension}`], {
            compilerOptions: { ...compilerOptions, allowJs: true },
          }),
        },
        ['tsconfig.json', 'dep.json'],
        'closed',
        ts,
        { noEmitForJsFiles },
      );
      const obligation = adapter.snapshot.obligations[0]!;
      expect(summarizeCompilationObligation(obligation)).toBe(
        noEmitForJsFiles ? 'not-required' : 'required',
      );
      const oracle = ts.createProgram({
        rootNames: [...project.fileNames],
        options: project.options,
      });
      // noEmitForJsFiles suppresses emit, not Program membership.
      expect(
        oracle.getSourceFile(fixture.path(`value${extension}`)),
      ).toBeDefined();
      expect(
        adapter.program.getSourceFile(fixture.path(`value${extension}`)),
      ).toBeUndefined();
      expect(adapter.snapshot.failures).toEqual([]);
    },
  );

  it.each(['resolved', 'unresolved', 'unavailable'] as const)(
    'retains noResolve absence with %s resolution',
    async (resolution) => {
      const compiler =
        resolution === 'unavailable'
          ? compilerWithReferenceFault('resolution')
          : ts;
      const { adapter } = await setup(
        {
          'tsconfig.json': config(['main.ts'], {
            compilerOptions: {
              ...compilerOptions,
              noResolve: true,
              noLib: true,
              types: [],
            },
          }),
          'main.ts': `import "./${resolution === 'unresolved' ? 'missing' : 'value'}.js"; export {};`,
          'value.ts': 'export {};',
          'dep.json': config(['value.ts']),
        },
        ['tsconfig.json', 'dep.json'],
        'closed',
        compiler,
      );
      expect(adapter.snapshot.resolutions[0]!.state).toBe(resolution);
      expect(
        summarizeCompilationObligation(adapter.snapshot.obligations[0]!),
      ).toBe('not-required');
      expect(adapter.snapshot.run).toBe('completed');
      expect(nativeCollectionStatus(adapter.snapshot)).toMatchObject({
        execution: 'completed',
        traversal: 'complete-within-boundary',
        compilationRelations:
          resolution === 'unavailable' ? 'undetermined' : 'determined',
      });
    },
  );

  it.each(
    ['none', 'unavailable', 'throw', 'unsupported-error'].flatMap((fault) =>
      ['ts', 'js'].map((extension) => ({ fault, extension })),
    ),
  )(
    'isolates augmentation and import with reference observation $fault, target $extension',
    async ({ fault, extension }) => {
      const { adapter, fixture } = await setup(
        {
          'tsconfig.json': config(['main.ts'], {
            compilerOptions: {
              ...compilerOptions,
              noLib: true,
              types: [],
              composite: true,
              allowJs: true,
            },
            references: [{ path: './other.json' }],
          }),
          'main.ts':
            'import "./value.js"; declare module "./value.js" { interface Extra {} } export {};',
          [`value.${extension}`]: 'export const value=1;',
          'dep.json': config([`value.${extension}`], {
            compilerOptions: { ...compilerOptions, allowJs: true },
          }),
          'other.json': config(['other.ts']),
          'other.ts': 'export {};',
        },
        ['tsconfig.json', 'dep.json', 'other.json'],
        'closed',
        compilerWithReferenceFault(
          fault as Parameters<typeof compilerWithReferenceFault>[0],
        ),
      );
      const observations = adapter.modules.filter(
        (entry) => entry.literal.text === './value.js',
      );
      expect(observations.map((entry) => entry.role)).toEqual([
        'import',
        'augmentation',
      ]);
      const obligations = observations.map(
        (entry) =>
          adapter.snapshot.obligations.find((item) =>
            item.requestIds.includes(entry.requestId),
          )!,
      );
      expect(obligations.map((item) => item.existence.state)).toEqual([
        'present',
        'absent',
      ]);
      expect(obligations.map(summarizeCompilationObligation)).toEqual([
        fault === 'none' ? 'required' : 'unknown',
        'not-required',
      ]);
      expect(adapter.snapshot.run).toBe(
        fault === 'throw' || fault.endsWith('error')
          ? 'unavailable'
          : 'completed',
      );
      expect(nativeCollectionStatus(adapter.snapshot).traversal).toBe(
        fault === 'throw' || fault.endsWith('error')
          ? 'incomplete'
          : 'complete-within-boundary',
      );
      expect(adapter.snapshot.failures.length).toBe(
        fault === 'throw' || fault.endsWith('error') ? 1 : 0,
      );
      expect(
        adapter.program.getSourceFiles().map((file) => file.fileName),
      ).toEqual([fixture.path('main.ts')]);
      // The fact stage must not re-enter a getter after the evidence is frozen.
      Object.assign(adapter.program, {
        getRedirectFromSourceFile: () => {
          throw new Error('late getter');
        },
      });
      const facts = nativeProgramFacts(adapter, nativeProgramRecords(adapter));
      expect(
        facts
          .values()
          .map((fact) => fact.nativeEvidence!.obligation!.existence.state)
          .toArray(),
      ).toEqual(['present', 'absent']);
    },
  );

  it.each(['.d.ts', '.json'] as const)(
    'keeps reference membership without outputDts for %s',
    async (extension) => {
      const { adapter, fixture } = await setup(
        {
          'tsconfig.json': config(['main.ts'], {
            compilerOptions: {
              ...compilerOptions,
              resolveJsonModule: true,
              noLib: true,
              types: [],
            },
            references: [{ path: './dep.json' }],
          }),
          'main.ts': `/// <reference path="./value${extension}" />\nexport {};`,
          [`value${extension}`]:
            extension === '.json' ? '{"value":1}' : 'export interface Value {}',
          'dep.json': config([`value${extension}`], {
            compilerOptions: {
              ...compilerOptions,
              composite: true,
              resolveJsonModule: true,
            },
          }),
        },
        ['tsconfig.json', 'dep.json'],
      );
      const reference = adapter.references.get(
        fixture.path(`value${extension}`),
      );
      expect(reference).toMatchObject({
        state: 'observed',
        referenceConfig: fixture.path('dep.json'),
        redirect: undefined,
      });
      const obligation = adapter.snapshot.obligations[0]!;
      expect(obligation.targetConfigId).toBe(fixture.path('dep.json'));
      expect(obligation.existence.state).toBe(
        extension === '.json' ? 'unknown' : 'absent',
      );
      if (extension === '.json')
        expect(obligation.structure.state).toBe('unknown');
      expect(adapter.snapshot.relations).toContainEqual(
        expect.objectContaining({
          kind: 'explicit-reference',
          targetConfigId: fixture.path('dep.json'),
        }),
      );
      expect(adapter.snapshot.failures).toEqual([]);
    },
  );

  it('does not classify allowNonTsExtensions as JavaScript qualification', async () => {
    const { adapter } = await setup(
      {
        'tsconfig.json': config(['main.ts'], {
          compilerOptions: {
            ...compilerOptions,
            noLib: true,
            types: [],
            allowJs: true,
          },
        }),
        'main.ts': '/// <reference path="./value.vue" />\nexport {};',
        'value.vue': 'export const value=1;',
        'dep.json': config(['value.vue']),
      },
      ['tsconfig.json', 'dep.json'],
      'closed',
      ts,
      { allowNonTsExtensions: true },
    );
    expect(adapter.snapshot.obligations[0]!.existence).toMatchObject({
      state: 'unknown',
      gapIds: ['target-emission-rule-unqualified-for-extension'],
    });
  });
});

function compilerWithReferenceFault(
  fault: 'none' | 'unavailable' | 'throw' | 'resolution' | 'unsupported-error',
): typeof ts {
  const createProgram: typeof ts.createProgram = (...arguments_: unknown[]) => {
    const program = Reflect.apply(
      ts.createProgram,
      ts,
      arguments_,
    ) as ts.Program;
    if (fault === 'none') return program;
    if (fault === 'resolution')
      return { ...program, getResolvedModule: () => {} };
    return Object.assign(program, {
      getRedirectFromSourceFile:
        fault === 'throw' || fault === 'unsupported-error'
          ? () => {
              throw new NativeObservationError(
                fault === 'throw' ? 'internal' : 'unsupported',
                'reference getter failed',
              );
            }
          : undefined,
      getProjectReferenceRedirect: undefined,
      getResolvedProjectReferenceToRedirect: undefined,
    });
  };
  return { ...ts, createProgram };
}

describe('actual declaration target membership', () => {
  it.each(
    ['d.ts', 'd.mts', 'd.cts'].flatMap((extension) =>
      ['config', 'type', 'path', 'module'].flatMap((channel) =>
        [false, true].map((preserveSymlinks) => ({
          extension,
          channel,
          preserveSymlinks,
        })),
      ),
    ),
  )(
    'keeps $channel $extension actual targets with preserveSymlinks=$preserveSymlinks',
    async ({ extension, channel, preserveSymlinks }) => {
      const alias = `node_modules/proof/index.${extension}`;
      const real = `real/index.${extension}`;
      const entry =
        channel === 'module'
          ? 'import "proof"; export {};'
          : channel === 'config'
            ? 'export {};'
            : `/// <reference ${channel === 'type' ? 'types' : 'path'}="./${alias}" />\nexport {};`;
      const files = {
        'tsconfig.json': config(['main.ts'], {
          compilerOptions: {
            ...compilerOptions,
            composite: true,
            noLib: true,
            types: channel === 'config' ? [`./${alias}`] : [],
            preserveSymlinks,
          },
        }),
        'b.json': config([alias], {
          compilerOptions: {
            ...compilerOptions,
            composite: true,
            noLib: true,
            types: [],
          },
        }),
        'main.ts': entry,
        [real]: 'export declare const value: number;',
        'real/package.json': JSON.stringify({
          name: 'proof',
          types: `./index.${extension}`,
        }),
      };
      const fixture = await createSemanticRepairFixture(files);
      cleanups.push(fixture.cleanup);
      await mkdir(fixture.path('node_modules'), { recursive: true });
      await symlink(
        fixture.path('real'),
        fixture.path('node_modules/proof'),
        'junction',
      );
      const parsed = fixture.parse();
      const coverage = collectSourceConfigCoverage({
        universe: {
          id: 'aliases',
          revision: '1',
          inputVersion: '1',
          selectionEvidenceId: 'configs',
          scopeFingerprint: 'aliases',
          sourceConfigIds: ['tsconfig.json', 'b.json'].map((name) =>
            fixture.path(name),
          ),
          discovery: 'closed',
        },
        parse: (configPath) =>
          parseTypeScriptProjectConfig({ configPath, tsModule: ts }),
      });
      const context = createNativeDependencyContext({
        configPath: fixture.path('tsconfig.json'),
        fileNames: parsed.fileNames,
        options: parsed.options,
        workspaceSourceBoundary: createWorkspaceSourceBoundary(
          parsed.fileNames,
          undefined,
          coverage,
        ),
      });
      try {
        const snapshot = context.nativeEvidence!;
        expect(snapshot.failures).toEqual([]);
        const resolution = snapshot.resolutions.find((item) =>
          item.target?.lexicalPath.endsWith(`index.${extension}`),
        )!;
        const isAliasSelected = preserveSymlinks || channel === 'path';
        const target = fixture.path(isAliasSelected ? alias : real);
        expect(resolution.target?.lexicalPath).toBe(target);
        const membership = snapshot.coverage.find(
          (item) => item.target.lexicalPath === target,
        )!;
        expect(membership.members.map((member) => member.configId)).toEqual(
          isAliasSelected ? [fixture.path('b.json')] : [],
        );
        expect(membership.state).toBe(isAliasSelected ? 'unique' : 'uncovered');
        expect(resolution.compilerLoad === 'loaded').toBe(!isAliasSelected);
        const host = ts.createCompilerHost(parsed.options);
        const program = ts.createProgram({
          rootNames: parsed.fileNames,
          options: parsed.options,
          host,
        });
        expect(program.getSourceFile(target)?.fileName).toBe(target);
      } finally {
        context.dispose();
      }
    },
  );
});

it('does not transfer a declaration root grant to its physical alias', async () => {
  const fixture = await createSemanticRepairFixture({
    'tsconfig.json': config(['alias/api.d.ts']),
    'real/api.d.ts': 'export type Value = number;',
  });
  cleanups.push(fixture.cleanup);
  await symlink(fixture.path('real'), fixture.path('alias'), 'junction');
  const root = fixture.path('alias/api.d.ts');
  const coverage = collectSourceConfigCoverage({
    universe: {
      id: 'roots',
      revision: '1',
      inputVersion: '1',
      selectionEvidenceId: 'config',
      scopeFingerprint: 'roots',
      sourceConfigIds: [fixture.path('tsconfig.json')],
      discovery: 'closed',
    },
    parse: (configPath) =>
      parseTypeScriptProjectConfig({ configPath, tsModule: ts }),
  });
  const frontier = new NativeProgramFrontier(
    fixture.path('tsconfig.json'),
    [root],
    coverage,
  );
  expect(frontier.inspect(root).decision).toEqual({
    action: 'expand',
    basis: 'covered-declaration',
  });
  const real = frontier.inspect(fixture.path('real/api.d.ts'));
  expect(real.coverage.state).toBe('uncovered');
  expect(real.decision).toEqual({
    action: 'expand',
    basis: 'consumer-declaration',
  });
});

describe('built-in lib.*.d.ts skipping in bounded Native Programs', () => {
  it('skips bundled compiler lib.*.d.ts in ordinary bounded Programs while preserving library requests, @types, and type-evidence loading', async () => {
    const { fixture, project, coverage, adapter } = await setup({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          lib: ['ES2022'],
          types: ['ambient-pkg'],
        },
        files: ['src/index.ts', 'src/local.ts'],
      }),
      'src/local.ts': 'export const value = 1;',
      'src/index.ts': [
        '/// <reference lib="es2022.array" />',
        'import { value } from "./local.js";',
        'export const doubled = [value].flatMap((n) => [n, n]);',
      ].join('\n'),
      'node_modules/@types/ambient-pkg/package.json': JSON.stringify({
        name: '@types/ambient-pkg',
        version: '1.0.0',
        types: 'index.d.ts',
      }),
      'node_modules/@types/ambient-pkg/index.d.ts':
        'declare const AMBIENT_VALUE: number;',
    });
    const defaultLibraryDirectory = normalizeAbsolutePath(
      path.dirname(ts.getDefaultLibFilePath(project.options)),
    );
    const isBundledCompilerLibrary = (fileName: string) =>
      normalizeAbsolutePath(fileName).startsWith(`${defaultLibraryDirectory}/`);

    const ordinarySourceFiles = adapter.program
      .getSourceFiles()
      .map((sf) => normalizeAbsolutePath(sf.fileName));
    expect(ordinarySourceFiles.filter(isBundledCompilerLibrary)).toEqual([]);
    expect(adapter.program.getCompilerOptions().noLib).toBeUndefined();
    expect(ordinarySourceFiles).toContain(
      fixture.path('node_modules/@types/ambient-pkg/index.d.ts'),
    );
    expect(adapter.snapshot.failures).toEqual([]);
    expect(nativeCollectionStatus(adapter.snapshot)).toMatchObject({
      execution: 'completed',
      traversal: 'complete-within-boundary',
      compilationRelations: 'determined',
    });
    const librarySpecifiers = adapter.snapshot.requests
      .filter((request) => request.channel === 'library')
      .map((request) => request.specifier);
    expect(librarySpecifiers).toContain('lib.es2022.d.ts');
    expect(librarySpecifiers).toContain('es2022.array');
    expect(
      adapter.snapshot.resolutions.some(
        (resolution) =>
          resolution.target?.lexicalPath === fixture.path('src/local.ts'),
      ),
    ).toBe(true);

    const typeEvidence = new NativeObservationAdapter({
      project,
      coverage,
      context: adapter.options.context,
      profileRole: 'type-evidence',
    });
    const typeEvidenceSourceFiles = typeEvidence.program
      .getSourceFiles()
      .map((sf) => normalizeAbsolutePath(sf.fileName));
    expect(
      typeEvidenceSourceFiles.filter(isBundledCompilerLibrary).length,
    ).toBeGreaterThan(0);
  });

  it('retains @typescript/lib-* replacements and workspace-covered lib.*.d.ts files in bounded Programs', async () => {
    const { fixture, adapter } = await setup({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          lib: ['DOM', 'ES2022'],
          libReplacement: true,
          types: [],
        },
        files: ['src/index.ts', 'src/lib.custom.d.ts'],
      }),
      'src/index.ts': 'export const value: CustomGlobal = 1;',
      'src/lib.custom.d.ts': 'declare type CustomGlobal = number;',
      'node_modules/@typescript/lib-dom/package.json': JSON.stringify({
        name: '@typescript/lib-dom',
        version: '1.0.0',
        types: 'index.d.ts',
      }),
      'node_modules/@typescript/lib-dom/index.d.ts':
        'interface ReplacementDomMarker {}',
    });
    const loadedFiles = adapter.program
      .getSourceFiles()
      .map((sf) => normalizeAbsolutePath(sf.fileName));
    expect(adapter.snapshot.failures).toEqual([]);
    expect(loadedFiles).toContain(
      fixture.path('node_modules/@typescript/lib-dom/index.d.ts'),
    );
    expect(loadedFiles).toContain(fixture.path('src/lib.custom.d.ts'));
  });
});
