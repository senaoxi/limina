import type { ResolvedCheckerModuleName } from '#checkers';
import {
  createImportAnalysisContext,
  type ImportAnalysisContext,
  type ImportRecord,
} from '#core/import-analysis/runner';
import {
  collectProjectDependencies,
  collectRuntimeProjectDependencies,
  createProjectDependencyCaches,
  projectDependencyCreatesSourceEdge,
  type ProjectDependencyPreparation,
  type ProjectSemanticContext,
  withProjectDependencyReplay,
} from '#core/project-dependencies/runner';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { parseVueQuery } from '../core/analysis-cache/vue-schema';
import type { CompilationObligationProof } from '../core/dependency-semantics';
import type { PreparedDependencyFact } from '../core/framework-semantic/contracts';
import { prepareResolvedFrameworkCandidates } from '../core/framework-semantic/prepared-dependency';
import { createPreparedFact } from '../core/framework-semantic/prepared-type-evidence';
import { cloneProjectDependencyPreparation } from '../core/project-dependencies/cache';
import type { ProjectDependencyCollection } from '../core/project-dependencies/contracts';
import { collectPreparedProjectDependencyFact } from '../core/project-dependencies/dependency-record';
import { createUnobservedDependencyEvidence } from '../core/project-dependencies/evidence';
import {
  createWorkspaceSourceBoundary,
  createWorkspaceSourceBoundaryFromProjects,
} from '../core/typescript-semantic';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createFixturePathResolver, toPortablePath } from './helpers/path';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const temporaryRoots: string[] = [];

function createRecord(filePath: string, specifier: string): ImportRecord {
  return {
    domain: filePath.endsWith('.vue') ? 'vue-script' : 'typescript',
    filePath,
    kind: 'static',
    line: 1,
    locator: { occurrence: 0, sourceEnd: 14, sourceStart: 7 },
    specifier,
  };
}

function createSemanticContext(options: {
  family: ProjectSemanticContext['semanticAuthority']['family'];
  fileName: string;
  rootDir: string;
}): ProjectSemanticContext {
  const fixturePath = createFixturePathResolver(options.rootDir);
  const fileName = createFixturePathResolver(path.dirname(options.fileName))(
    path.basename(options.fileName),
  );
  const rootDirectory = fixturePath();
  const context: ProjectSemanticContext = {
    compilerOptions: {
      module: 99,
      moduleResolution: 100,
      target: 99,
    },
    configPath: fixturePath('tsconfig.json'),
    extensions: options.family === 'vue' ? ['.vue'] : [],
    fileNames: [fileName],
    generation: 1,
    packageRootByFileName: new Map([[fileName, rootDirectory]]),
    packageRootDir: rootDirectory,
    references: [],
    resolverConfigPath: fixturePath('tsconfig.json'),
    semanticAuthority: {
      family: options.family,
      kind: 'locked',
      source: 'explicit',
    },
    workspaceSourceBoundary: createWorkspaceSourceBoundaryFromProjects([
      {
        configPath: fixturePath('tsconfig.json'),
        fileNames: [fileName],
        packageRootDir: rootDirectory,
      },
    ]),
  };
  if (options.family === 'vue') {
    context.vueSemanticIdentity = {
      profilesByFileName: new Map([[fileName, 'vue-sfc']]),
    } as unknown as ProjectSemanticContext['vueSemanticIdentity'];
  }
  return context;
}

function createTarget(
  resolvedFileName: string,
  resolvedBy: ResolvedCheckerModuleName['resolvedBy'] = 'checker-source',
): ResolvedCheckerModuleName {
  return {
    isExternalLibraryImport: false,
    resolvedBy,
    resolvedFileName,
    resolutionOrigin: {
      version: 1,
      compiler: ts.version,
      route: 'local',
      target: resolvedFileName,
    },
  };
}

// Adapter-port fixture: request discovery is exercised with real Programs in
// generated-graph.spec.ts; these tests isolate downstream fact consumption.
function compilerProof(
  record: ImportRecord,
  target: string | null,
): CompilationObligationProof {
  return {
    state:
      target === null || /\.d\.[cm]?ts$/.test(target) ? 'absent' : 'present',
    contextConfig: path.join(path.dirname(record.filePath), 'tsconfig.json'),
    reason: 'fixture-compiler-input-proof',
    requests: [
      {
        fileName: record.filePath,
        start: record.locator.sourceStart,
        end: record.locator.sourceEnd,
        specifier: record.specifier,
        mode: undefined,
        role: 'import',
        target,
      },
    ],
  };
}

function createFact(options: {
  record: ImportRecord;
  semanticSpecifier?: string;
  target?: ResolvedCheckerModuleName | null;
  typeEvidence?: PreparedDependencyFact['typeEvidence'];
}): PreparedDependencyFact {
  const target = options.target ?? null;
  const typeEvidence =
    options.typeEvidence ??
    (target === null
      ? { kind: 'missing' as const }
      : {
          filePath: target.resolvedFileName,
          kind: 'checker-source' as const,
        });
  const semanticSpecifier = options.semanticSpecifier ?? './target.js';
  return {
    compilationObligation: compilerProof(
      options.record,
      target?.resolvedFileName ?? null,
    ),
    framework: 'vue',
    importRecord: { ...options.record, specifier: semanticSpecifier },
    provenance: 'strict-source-map',
    resolutionMode: 'import',
    semanticSpecifier,
    target,
    typeEvidence,
  };
}

function withPreparedFact(fact: PreparedDependencyFact): {
  context: ImportAnalysisContext;
  resolveCheckerImportEvidence: ReturnType<typeof vi.fn>;
  resolveOxcImport: ReturnType<typeof vi.fn>;
} {
  const base = createImportAnalysisContext();
  const resolveCheckerImportEvidence = vi.fn(() => {
    throw new Error('framework prepared facts must not be re-resolved');
  });
  const resolveOxcImport = vi.fn(() => {
    throw new Error('locked framework facts must not use Oxc rescue');
  });
  return {
    context: {
      ...base,
      collectCheckerSupportInputs: () =>
        fact.target === null
          ? []
          : [{ filePath: fact.target.resolvedFileName, records: [] }],
      collectCheckerTypeEnvironmentEntries: () => [],
      prepareCheckerSemanticDependencies: vi.fn(() => ({
        directSourceRecords: [],
        facts: [fact],
        kind: 'supported' as const,
        unmapped: [],
      })),
      resolveCheckerImportEvidence,
      resolveOxcImport,
    },
    resolveCheckerImportEvidence,
    resolveOxcImport,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((rootDirectory) =>
        rm(rootDirectory, { force: true, recursive: true }),
      ),
  );
});

describe('project dependency authority', () => {
  it.each(['astro', 'svelte'] as const)(
    'restores the physical TypeScript companion under %s authority',
    async (family) => {
      const fixture = await createSemanticRepairFixture({
        'tsconfig.json': '{"files":["companion.ts","target.ts"]}',
        'companion.ts': 'import { value } from "./target"; export { value };',
        'target.ts': 'export const value = 1;',
      });
      const companion = fixture.path('companion.ts');
      const target = fixture.path('target.ts');
      const context = createSemanticContext({
        family,
        fileName: companion,
        rootDir: fixture.root,
      });
      context.analysisChecker = family === 'astro' ? 'astro' : 'svelte-check';
      context.compilerOptions = {
        ...context.compilerOptions,
        noLib: true,
        types: [],
      };
      context.fileNames = [companion, target];
      context.workspaceSourceBoundary = createWorkspaceSourceBoundary(
        context.fileNames,
        undefined,
        readFixtureSourceCoverage([context.configPath]),
      );
      const collect = (cache: NativeAnalysisCache) => {
        const importAnalysis = createImportAnalysisContext();
        try {
          return collectProjectDependencies({
            context,
            caches: createProjectDependencyCaches(cache),
            importAnalysis,
          });
        } finally {
          importAnalysis.dispose?.();
        }
      };
      try {
        const seed = new NativeAnalysisCache('fixture', undefined, 'config');
        const original = collect(seed);
        const prior = seed.snapshot();
        const warm = new NativeAnalysisCache('fixture', prior, 'config');
        const restored = collect(warm);
        expect(warm.metrics.restoredContexts).toBe(1);
        const records = Object.values(prior.contexts);
        expect(records).toHaveLength(1);
        expect(new Set(records[0]?.native?.inventory.members)).toEqual(
          new Set([companion, target]),
        );
        expect(restored.failures.map((item) => item.stage)).toEqual(
          original.failures.map((item) => item.stage),
        );
        expect(
          restored.dependencies.map((item) => item.resolvedFilePath),
        ).toEqual(original.dependencies.map((item) => item.resolvedFilePath));

        context.virtualFiles = new Map([[context.configPath, '{}']]);
        const overlay = new NativeAnalysisCache('fixture', prior, 'config');
        collect(overlay);
        expect(overlay.metrics.restoredContexts ?? 0).toBe(0);
        expect(overlay.metrics[`fallback-${family}`]).toBeGreaterThan(0);

        delete context.virtualFiles;
        await writeFile(companion, 'export const changed = true;');
        const changed = new NativeAnalysisCache('fixture', prior, 'config');
        collect(changed);
        expect(changed.metrics.restoredContexts ?? 0).toBe(0);
        expect(changed.metrics.semanticPrograms).toBe(1);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['missing', 'unknown', 'absent'] as const)(
    'does not promote resolution alone when the Vue input proof is %s',
    (state) => {
      const file = createFixturePathResolver('/virtual/vue-input-proof');
      const fact = createFact({
        record: createRecord(file('App.vue'), './target'),
        target: createTarget(file('target.ts')),
      });
      fact.compilationObligation =
        state === 'missing'
          ? undefined
          : { ...fact.compilationObligation!, state };
      const analysis = withPreparedFact(fact);
      try {
        const collection = collectProjectDependencies({
          context: createSemanticContext({
            family: 'vue',
            fileName: file('App.vue'),
            rootDir: file(),
          }),
          importAnalysis: analysis.context,
        });
        if (state === 'absent') {
          expect(collection.failures).toEqual([]);
          expect(collection.dependencies).toMatchObject([
            { referenceRequirement: null },
          ]);
        } else {
          expect(collection.dependencies).toEqual([]);
          expect(collection.failures).toMatchObject([
            { decision: { state: 'pending', need: 'compilation-obligation' } },
          ]);
        }
      } finally {
        analysis.context.dispose?.();
      }
    },
  );
  it('keeps the first closure fact per occurrence within each Vue collection', () => {
    const fixturePath = createFixturePathResolver('/workspace/vue-occurrences');
    const sourceFile = fixturePath('App.vue');
    const record = createRecord(sourceFile, './target');
    const second = {
      ...record,
      line: 2,
      locator: { occurrence: 1, sourceStart: 30, sourceEnd: 38 },
    };
    for (const targetName of ['first.ts', 'replacement.ts']) {
      const target = createTarget(fixturePath(targetName));
      const distinct = createTarget(fixturePath('distinct.ts'));
      const facts = [
        createFact({ record, target }),
        createFact({ record, target: createTarget(fixturePath('later.ts')) }),
        createFact({ record: second, target: distinct }),
      ];
      const prepared = withPreparedFact(facts[0]!);
      const context = createSemanticContext({
        family: 'vue',
        fileName: sourceFile,
        rootDir: fixturePath(),
      });
      try {
        const collection = collectProjectDependencies({
          context,
          importAnalysis: {
            ...prepared.context,
            prepareCheckerSemanticDependencies: () => ({
              directSourceRecords: [],
              facts,
              kind: 'supported',
              unmapped: [],
            }),
          },
        });
        expect(collection.failures).toEqual([]);
        expect(collection.dependencies).toHaveLength(3);
        expect(
          collection.declarationClosure?.links.map((link) => link.target),
        ).toEqual([
          target.resolvedFileName,
          target.resolvedFileName,
          distinct.resolvedFileName,
        ]);
        expect(
          collection.declarationClosure?.requirements.map((entry) => ({
            target: entry.requirement.targetFileName,
            occurrence: entry.occurrence.locator.occurrence,
          })),
        ).toEqual([
          { target: target.resolvedFileName, occurrence: 0 },
          { target: distinct.resolvedFileName, occurrence: 1 },
        ]);
        expect(prepared.resolveCheckerImportEvidence).not.toHaveBeenCalled();
      } finally {
        prepared.context.dispose?.();
      }
    }
  });

  it('uses runtime source resolution without creating Native compilation obligations', async () => {
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), 'limina-project-deps-'),
    );
    temporaryRoots.push(temporaryRoot);
    const fixturePath = createFixturePathResolver(temporaryRoot);
    const rootDirectory = fixturePath();
    const sourceFile = fixturePath('index.ts');
    const targetFile = fixturePath('target.ts');
    await writeFile(sourceFile, "import './target';\n", 'utf8');
    await writeFile(targetFile, 'export const target = true;\n', 'utf8');
    const base = createImportAnalysisContext();
    const resolveOxcImport = vi.fn(base.resolveOxcImport);

    const collection = collectRuntimeProjectDependencies({
      context: createSemanticContext({
        family: 'typescript',
        fileName: sourceFile,
        rootDir: rootDirectory,
      }),
      importAnalysis: { ...base, resolveOxcImport },
    });

    expect(collection.failures).toEqual([]);
    expect(collection.dependencies).toMatchObject([
      {
        importRecord: { specifier: './target' },
        provenance: 'direct-source',
        resolvedFilePath: targetFile,
        targetKind: 'source',
        typeEvidence: undefined,
        referenceRequirement: null,
      },
    ]);
    expect(collection.nativeEvidence).toBeUndefined();
    expect(collection.referenceInputs).toEqual([]);
    expect(collection.dependencies[0]?.nativeFact).toBeUndefined();
    expect(resolveOxcImport).not.toHaveBeenCalled();
  });

  it('isolates runtime syntax across physical text changes, virtual inputs, and callers', async () => {
    const fixture = await createSemanticRepairFixture({
      'index.ts': "import './first';\n",
      'first.ts': 'export {};',
      'second.ts': 'export {};',
      'overlay.ts': 'export {};',
    });
    const source = fixture.path('index.ts');
    const caches = createProjectDependencyCaches();
    const importAnalysis = createImportAnalysisContext();
    const context = createSemanticContext({
      family: 'typescript',
      fileName: source,
      rootDir: fixture.root,
    });
    const collect = (
      config: string,
      virtualFiles?: ReadonlyMap<string, string>,
    ) =>
      collectRuntimeProjectDependencies({
        caches,
        context: { ...context, configPath: fixture.path(config), virtualFiles },
        importAnalysis,
      });
    try {
      const first = collect('first.json');
      expect(first.dependencies).toMatchObject([
        { importRecord: { specifier: './first', locator: { sourceStart: 7 } } },
      ]);
      first.dependencies[0]!.importRecord.locator.sourceStart = -1;
      expect(collect('other.json').dependencies).toMatchObject([
        { importRecord: { specifier: './first', locator: { sourceStart: 7 } } },
      ]);

      const overlay = collect(
        'overlay.json',
        new Map([[source, "import './overlay';\n"]]),
      );
      expect(overlay.dependencies).toMatchObject([
        { resolvedFilePath: fixture.path('overlay.ts') },
      ]);

      await writeFile(source, "\nimport './second';\n");
      expect(collect('updated.json').dependencies).toMatchObject([
        { importRecord: { specifier: './second', line: 2 } },
      ]);
    } finally {
      importAnalysis.dispose?.();
      await fixture.cleanup();
    }
  });

  it('uses the admitted triple-slash path target without module reinterpretation', async () => {
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), 'limina-project-deps-triple-'),
    );
    temporaryRoots.push(temporaryRoot);
    const fixturePath = createFixturePathResolver(temporaryRoot);
    const rootDirectory = fixturePath();
    const sourceFile = fixturePath('index.ts');
    const targetFile = fixturePath('env.d.ts');
    await writeFile(
      sourceFile,
      '/// <reference path="./env.d.ts" />\nexport {};\n',
      'utf8',
    );
    await writeFile(targetFile, 'declare const environment: true;\n', 'utf8');
    const base = createImportAnalysisContext();
    const channels: string[] = [];
    const importAnalysis = {
      ...base,
      resolveCheckerImportEvidence: vi.fn(
        (
          ...arguments_: Parameters<
            ImportAnalysisContext['resolveCheckerImportEvidence']
          >
        ) => {
          const record = arguments_[0];
          const context = arguments_[3];
          const semanticContext = Array.isArray(context)
            ? undefined
            : context?.typeScriptSemanticContext;
          channels.push(semanticContext!.resolveImportRecord(record).channel);
          return base.resolveCheckerImportEvidence(...arguments_);
        },
      ),
    } satisfies ImportAnalysisContext;

    const collection = collectProjectDependencies({
      context: createSemanticContext({
        family: 'typescript',
        fileName: sourceFile,
        rootDir: rootDirectory,
      }),
      importAnalysis,
    });

    expect(collection.failures).toEqual([]);
    expect(collection.dependencies).toMatchObject([
      {
        importRecord: { kind: 'triple-slash-path' },
        provenance: 'direct-source',
        resolutionMode: 'default',
        resolvedFilePath: targetFile,
        targetKind: 'declaration',
      },
    ]);
    expect(channels).toEqual(['triple-slash-path']);
  });

  it('uses occurrence-specific NodeNext modes in locked dependency collection', async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(tmpdir(), 'limina-project-deps-nodenext-'),
    );
    const temporaryRoot = await realpath(temporaryDirectory);
    temporaryRoots.push(temporaryRoot);
    const fixturePath = createFixturePathResolver(temporaryRoot);
    const rootDirectory = fixturePath();
    const sourceFile = fixturePath('index.mts');
    await mkdir(fixturePath('node_modules/dual'), { recursive: true });
    await writeFile(
      sourceFile,
      [
        "import imported from 'dual';",
        "import required = require('dual');",
        'void imported;',
        'void required;',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      fixturePath('node_modules/dual/package.json'),
      JSON.stringify({
        exports: {
          '.': {
            import: { default: './import.js', types: './import.d.mts' },
            require: { default: './require.cjs', types: './require.d.cts' },
          },
        },
        name: 'dual',
        type: 'module',
        version: '1.0.0',
      }),
      'utf8',
    );
    await writeFile(
      fixturePath('node_modules/dual/import.d.mts'),
      'declare const value: "import"; export default value;\n',
      'utf8',
    );
    await writeFile(
      fixturePath('node_modules/dual/import.js'),
      'export default "import";\n',
      'utf8',
    );
    await writeFile(
      fixturePath('node_modules/dual/require.d.cts'),
      'declare const value: "require"; export = value;\n',
      'utf8',
    );
    await writeFile(
      fixturePath('node_modules/dual/require.cjs'),
      'module.exports = "require";\n',
      'utf8',
    );
    const context = createSemanticContext({
      family: 'typescript',
      fileName: sourceFile,
      rootDir: rootDirectory,
    });
    context.compilerOptions = {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2023,
    };

    const collection = collectProjectDependencies({
      context,
      importAnalysis: createImportAnalysisContext(),
    });

    expect(collection.failures).toEqual([]);
    expect(collection.dependencies).toMatchObject([
      {
        importRecord: { kind: 'static', specifier: 'dual' },
        resolutionMode: 'import',
        resolvedFilePath: toPortablePath(
          fixturePath('node_modules/dual/import.d.mts'),
        ),
      },
      {
        importRecord: { kind: 'import-equals', specifier: 'dual' },
        resolutionMode: 'require',
        resolvedFilePath: toPortablePath(
          fixturePath('node_modules/dual/require.d.cts'),
        ),
      },
    ]);
  });

  it('isolates admission-sensitive snapshots and does not rescue checker misses with workspace exports', async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(tmpdir(), 'limina-project-deps-cache-'),
    );
    const temporaryRoot = await realpath(temporaryDirectory);
    temporaryRoots.push(temporaryRoot);
    const fixturePath = createFixturePathResolver(temporaryRoot);
    const sourceFile = fixturePath('index.ts');
    const firstTarget = fixturePath('first.d.ts');
    const secondTarget = fixturePath('second.d.ts');
    await writeFile(sourceFile, "import 'workspace-package';\n", 'utf8');
    await writeFile(firstTarget, 'export declare const first: true;\n');
    await writeFile(secondTarget, 'export declare const second: true;\n');
    const caches = createProjectDependencyCaches();
    const context = createSemanticContext({
      family: 'typescript',
      fileName: sourceFile,
      rootDir: temporaryRoot,
    });
    const importAnalysis = createImportAnalysisContext();

    const first = collectProjectDependencies({
      caches,
      context,
      importAnalysis,
    });
    const semanticSnapshot = caches.typeScriptSemanticFactsCache
      .values()
      .toArray()[0]!;
    const resolveImportRecord = vi.fn(
      semanticSnapshot.resolveImportRecord.bind(semanticSnapshot),
    );
    caches.typeScriptSemanticFactsCache.set(
      caches.typeScriptSemanticFactsCache.keys().toArray()[0]!,
      { ...semanticSnapshot, resolveImportRecord },
    );
    const secondContext = {
      ...context,
      workspaceSourceBoundary: createWorkspaceSourceBoundary([
        sourceFile,
        secondTarget,
      ]),
    };
    const second = collectProjectDependencies({
      caches,
      context: secondContext,
      importAnalysis,
    });
    const cachedFirst = collectProjectDependencies({
      caches,
      context,
      importAnalysis,
    });

    expect(
      ts.resolveModuleName(
        'workspace-package',
        sourceFile,
        context.compilerOptions,
        ts.sys,
      ).resolvedModule,
    ).toBeUndefined();
    expect(caches.typeScriptSemanticFactsCache.size).toBe(2);
    expect(resolveImportRecord).not.toHaveBeenCalled();
    expect(first.dependencies).toEqual([]);
    expect(second.dependencies).toEqual([]);
    expect(cachedFirst.dependencies).toEqual([]);
    expect(first.observations).toMatchObject([{ kind: 'missing' }]);
  });

  it.each([
    {
      evidence: undefined,
      membership: undefined,
      requirement: undefined,
      need: 'type-evidence',
    },
    {
      evidence: { kind: 'missing' as const },
      membership: undefined,
      requirement: 'source-semantic',
      need: undefined,
    },
    {
      evidence: {
        kind: 'ambient' as const,
        modulePattern: 'dep',
        declarationFilePaths: ['/virtual/env.d.ts'],
      },
      membership: undefined,
      requirement: undefined,
      need: 'compiler-membership',
    },
    {
      evidence: {
        kind: 'ambient' as const,
        modulePattern: 'dep',
        declarationFilePaths: ['/virtual/env.d.ts'],
      },
      membership: 'covered' as const,
      requirement: null,
      need: undefined,
    },
    {
      evidence: {
        kind: 'ambient' as const,
        modulePattern: 'dep',
        declarationFilePaths: ['/virtual/env.d.ts'],
      },
      membership: 'not-covered' as const,
      requirement: 'compiler-membership',
      need: undefined,
    },
  ])(
    'keeps resolved implementation obligations independent of optional type evidence: %j',
    ({ evidence, membership }) => {
      const source = '/virtual/decision/App.vue';
      const target = '/virtual/decision/foreign.ts';
      const fact = createFact({
        record: createRecord(source, 'dep'),
        target: createTarget(target),
      });
      fact.typeEvidence = evidence;
      fact.compilerMembership = membership;
      const analysis = withPreparedFact(fact);
      const collection = collectProjectDependencies({
        context: createSemanticContext({
          family: 'vue',
          fileName: source,
          rootDir: '/virtual/decision',
        }),
        importAnalysis: analysis.context,
      });
      expect(collection.failures).toEqual([]);
      expect(collection.dependencies[0]?.referenceRequirement).toEqual({
        kind: 'source-semantic',
        targetFileName: target,
      });
      expect(collection.dependencies[0]?.resolvedFilePath).toBe(target);
      analysis.context.dispose?.();
    },
  );

  it('consumes a prepared source target without framework re-resolution', () => {
    const fixturePath = createFixturePathResolver('/virtual/mapped-vue');
    const rootDirectory = fixturePath();
    const sourceFile = fixturePath('App.vue');
    const targetFile = fixturePath('target.ts');
    const record = createRecord(sourceFile, './target.ts');
    const fact = {
      ...createFact({ record, target: createTarget(targetFile) }),
      importRecord: record,
    };
    const analysis = withPreparedFact(fact);

    const collection = collectProjectDependencies({
      context: createSemanticContext({
        family: 'vue',
        fileName: sourceFile,
        rootDir: rootDirectory,
      }),
      importAnalysis: analysis.context,
    });

    expect(collection.failures).toEqual([]);
    expect(collection.dependencies).toMatchObject([
      {
        evidence: {
          checker: {
            kind: 'framework',
            fact: { semanticSpecifier: './target.js' },
          },
        },
        framework: 'vue',
        importRecord: { filePath: sourceFile, specifier: './target.ts' },
        provenance: 'strict-source-map',
        resolvedFilePath: targetFile,
        typeEvidence: { filePath: targetFile, kind: 'checker-source' },
      },
    ]);
    expect(analysis.resolveCheckerImportEvidence).not.toHaveBeenCalled();
    expect(analysis.resolveOxcImport).not.toHaveBeenCalled();
  });

  it('classifies target-null ambient evidence as a semantic-only observation', () => {
    const rootDirectory = '/virtual/ambient-vue';
    const sourceFile = path.join(rootDirectory, 'App.vue');
    const fact = createFact({
      record: createRecord(sourceFile, './theme.css'),
      semanticSpecifier: './theme.css',
      target: null,
      typeEvidence: {
        declarationFilePaths: [path.join(rootDirectory, 'env.d.ts')],
        kind: 'ambient',
        modulePattern: '*.css',
      },
    });
    const analysis = withPreparedFact(fact);

    const collection = collectProjectDependencies({
      context: createSemanticContext({
        family: 'vue',
        fileName: sourceFile,
        rootDir: rootDirectory,
      }),
      importAnalysis: analysis.context,
    });

    expect(collection.dependencies).toEqual([]);
    expect(collection.failures).toEqual([]);
    // Ambient provision proves types, not a physical runtime resource.
    expect(collection.observations).toMatchObject([
      {
        importRecord: { specifier: './theme.css' },
        kind: 'semantic-only',
        resolutionMode: 'import',
        typeEvidence: { kind: 'ambient', modulePattern: '*.css' },
      },
    ]);
    expect(analysis.resolveCheckerImportEvidence).not.toHaveBeenCalled();
    expect(analysis.resolveOxcImport).not.toHaveBeenCalled();
  });

  it('keeps an existing resource missing without checker type evidence', async () => {
    const rootDirectory = await mkdtemp(
      path.join(tmpdir(), 'limina-resource-miss-'),
    );
    temporaryRoots.push(rootDirectory);
    const sourceFile = path.join(rootDirectory, 'App.vue');
    await mkdir(rootDirectory, { recursive: true });
    await writeFile(path.join(rootDirectory, 'theme.css'), '.app {}\n', 'utf8');
    const fact = createFact({
      record: createRecord(sourceFile, './theme.css'),
      semanticSpecifier: './theme.css',
      target: null,
      typeEvidence: { kind: 'missing' },
    });
    const analysis = withPreparedFact(fact);

    const collection = collectProjectDependencies({
      context: createSemanticContext({
        family: 'vue',
        fileName: sourceFile,
        rootDir: rootDirectory,
      }),
      importAnalysis: analysis.context,
    });

    expect(collection.dependencies).toEqual([]);
    expect(collection.failures).toEqual([]);
    expect(collection.observations).toMatchObject([
      { importRecord: { specifier: './theme.css' }, kind: 'missing' },
    ]);
    expect(analysis.resolveCheckerImportEvidence).not.toHaveBeenCalled();
    expect(analysis.resolveOxcImport).not.toHaveBeenCalled();
  });

  it('retains a resolved mapped dependency without asking the Program for type evidence', async () => {
    const fixture = await createSemanticRepairFixture({
      'main.ts': 'import { value } from "./target";',
      'target.ts': 'export const value = 1;',
    });
    try {
      const fileName = fixture.path('main.ts');
      const source = ts.createSourceFile(
        fileName,
        'import { value } from "./target";',
        ts.ScriptTarget.Latest,
        true,
      );
      const literal = (source.statements[0] as ts.ImportDeclaration)
        .moduleSpecifier as ts.StringLiteral;
      const record = {
        ...createRecord(fileName, './target'),
        locator: {
          occurrence: 0,
          sourceStart: literal.getStart(source),
          sourceEnd: literal.getEnd(),
        },
      };
      const target = createTarget(fixture.path('target.ts'));
      const preparation = prepareResolvedFrameworkCandidates({
        checkerName: 'vue-tsc',
        framework: 'vue',
        tsModule: ts,
        program: ts.createProgram({
          rootNames: [],
          options: { noLib: true, types: [] },
        }),
        resolved: [
          {
            compilationObligation: compilerProof(
              record,
              target.resolvedFileName,
            ),
            target,
            resolutionMode: 'import',
            candidate: {
              containingSourceFile: source,
              literal,
              framework: 'vue',
              identityId: 'unavailable-literal-context',
              provenance: 'strict-source-map',
              semanticSpecifier: './target',
              sourceRecord: record,
            },
          },
        ],
      });
      expect(preparation.kind).toBe('supported');
      if (preparation.kind !== 'supported') throw new Error(preparation.reason);
      expect(
        parseVueQuery('preparation', {
          ...preparation,
          directSourceRecords: [],
          unmapped: [],
        }),
      ).toBeDefined();
      const analysis = withPreparedFact(preparation.facts[0]!);
      const collection: ProjectDependencyCollection = {
        dependencies: [],
        failures: [],
        observations: [],
      };
      try {
        collectPreparedProjectDependencyFact({
          collection,
          fact: preparation.facts[0]!,
          request: {
            context: createSemanticContext({
              family: 'vue',
              fileName,
              rootDir: fixture.root,
            }),
            importAnalysis: analysis.context,
          },
        });
        expect(collection.failures).toEqual([]);
        expect(collection.dependencies).toMatchObject([
          {
            referenceRequirement: {
              kind: 'source-semantic',
              targetFileName: target.resolvedFileName,
            },
          },
        ]);
      } finally {
        analysis.context.dispose?.();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts a different declaration provider proven by the original checker Program', async () => {
    const fixture = await createSemanticRepairFixture({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          types: [],
          paths: { dep: ['./b/value.ts'] },
        },
        files: ['main.ts'],
        references: [{ path: './b' }],
      }),
      'main.ts': "import {value} from 'dep'; export {value};",
      'b/tsconfig.json': JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          outDir: 'out',
          types: [],
        },
        files: ['value.ts'],
      }),
      'b/value.ts': 'export const value = 1;',
    });
    const importAnalysis = createImportAnalysisContext();
    try {
      expect(
        ts
          .createSolutionBuilder(
            ts.createSolutionBuilderHost(ts.sys),
            [fixture.path('b/tsconfig.json')],
            {},
          )
          .build(),
      ).toBe(0);
      const parsed = fixture.parse();
      const program = ts.createProgram({
        rootNames: parsed.fileNames,
        options: parsed.options,
        projectReferences: parsed.projectReferences,
      });
      const source = program.getSourceFile(fixture.path('main.ts'))!;
      const statement = source.statements[0] as ts.ImportDeclaration;
      const literal = statement.moduleSpecifier as ts.StringLiteral;
      const record = {
        ...createRecord(source.fileName, 'dep'),
        locator: {
          occurrence: 0,
          sourceStart: literal.getStart(source),
          sourceEnd: literal.getEnd(),
        },
      };
      const fact = createPreparedFact({
        checkerName: 'vue-tsc',
        managedOutputLookup: undefined,
        program,
        tsModule: ts,
        resolved: {
          compilationObligation: {
            ...compilerProof(record, fixture.path('b/value.ts')),
            state: 'absent',
            reason: 'original-project-reference-satisfies-input',
          },
          resolutionMode: 'import',
          target: createTarget(fixture.path('b/value.ts')),
          candidate: {
            framework: 'vue',
            identityId: 'original-reference-context',
            provenance: 'direct-source',
            sourceRecord: record,
            containingSourceFile: source,
            literal,
            semanticSpecifier: 'dep',
          },
        },
      });
      expect(fact.redirect).toMatchObject({
        originalTarget: fixture.path('b/value.ts'),
        declarationTarget: fixture.path('b/out/value.d.ts'),
        availability: 'present',
      });
      expect(fact.typeEvidence).toBeUndefined();
      const collection: ProjectDependencyCollection = {
        dependencies: [],
        observations: [],
        failures: [],
      };
      collectPreparedProjectDependencyFact({
        collection,
        fact,
        request: {
          context: createSemanticContext({
            family: 'vue',
            fileName: source.fileName,
            rootDir: fixture.root,
          }),
          importAnalysis,
        },
      });
      expect(collection.failures).toEqual([]);
      expect(collection.dependencies).toMatchObject([
        {
          resolvedFilePath: fixture.path('b/value.ts'),
          referenceRequirement: null,
          typeEvidence: fact.typeEvidence,
        },
      ]);
    } finally {
      importAnalysis.dispose?.();
      await fixture.cleanup();
    }
  });

  it('does not replace a resolved target with an unrelated optional type provider', () => {
    const file = createFixturePathResolver('/virtual/mismatch-vue');
    const rootDirectory = file();
    const sourceFile = file('App.vue');
    const fact = createFact({
      record: createRecord(sourceFile, './target'),
      target: createTarget(file('target.ts')),
      typeEvidence: {
        filePath: file('other.ts'),
        kind: 'checker-source',
      },
    });
    const analysis = withPreparedFact(fact);

    const collection = collectProjectDependencies({
      context: createSemanticContext({
        family: 'vue',
        fileName: sourceFile,
        rootDir: rootDirectory,
      }),
      importAnalysis: analysis.context,
    });

    expect(collection.dependencies).toMatchObject([
      {
        resolvedFilePath: file('target.ts'),
        referenceRequirement: {
          kind: 'source-semantic',
          targetFileName: file('target.ts'),
        },
      },
    ]);
    expect(collection.failures).toEqual([]);
    expect(analysis.resolveCheckerImportEvidence).not.toHaveBeenCalled();
    expect(analysis.resolveOxcImport).not.toHaveBeenCalled();
  });

  it.each([
    {
      evidence: {
        filePath: '/virtual/mismatch-kind-vue/target.ts',
        kind: 'concrete-declaration' as const,
      },
      name: 'source target with declaration evidence',
      target: createTarget('/virtual/mismatch-kind-vue/target.ts'),
    },
    {
      evidence: {
        filePath: '/virtual/mismatch-kind-vue/target.d.ts',
        kind: 'checker-source' as const,
      },
      name: 'declaration target with source evidence',
      target: createTarget('/virtual/mismatch-kind-vue/target.d.ts'),
    },
    {
      evidence: {
        filePath: '/virtual/mismatch-kind-vue/target.d.mts',
        kind: 'checker-source' as const,
      },
      name: '.d.mts target with source evidence',
      target: createTarget(
        '/virtual/mismatch-kind-vue/target.d.mts',
        'typescript',
      ),
    },
  ])(
    'uses the structural target for $name at the same path',
    ({ evidence, target }) => {
      const rootDirectory = '/virtual/mismatch-kind-vue';
      const sourceFile = `${rootDirectory}/App.vue`;
      const fact = createFact({
        record: createRecord(sourceFile, './target'),
        target,
        typeEvidence: evidence,
      });
      const analysis = withPreparedFact(fact);

      const collection = collectProjectDependencies({
        context: createSemanticContext({
          family: 'vue',
          fileName: sourceFile,
          rootDir: rootDirectory,
        }),
        importAnalysis: analysis.context,
      });

      expect(collection.dependencies).toMatchObject([
        {
          resolvedFilePath: target.resolvedFileName,
          referenceRequirement: target.resolvedFileName.endsWith('/target.ts')
            ? {
                kind: 'source-semantic',
                targetFileName: target.resolvedFileName,
              }
            : null,
        },
      ]);
      expect(collection.observations).toEqual([]);
      expect(collection.failures).toEqual([]);
      expect(analysis.resolveCheckerImportEvidence).not.toHaveBeenCalled();
      expect(analysis.resolveOxcImport).not.toHaveBeenCalled();
    },
  );

  it('deep-clones prepared targets, ambient declarations, and managed sources', () => {
    const fact = createFact({
      record: createRecord('/workspace/App.vue', './types'),
      target: createTarget('/workspace/types.d.ts', 'typescript'),
      typeEvidence: {
        filePath: '/workspace/types.d.ts',
        kind: 'concrete-declaration',
        managedSource: {
          checkerNames: ['vue-tsc', 'tsc'],
          declarationFilePath: '/workspace/types.d.ts',
          mappedSourceFilePath: '/workspace/types.ts',
          reason: 'owned-source',
          sourceConfigPath: '/workspace/tsconfig.json',
        },
      },
    });
    const preparation: ProjectDependencyPreparation = {
      directSourceRecords: [],
      facts: [fact],
      failures: [],
      observations: [
        {
          evidence: createUnobservedDependencyEvidence({
            context: createSemanticContext({
              family: 'vue',
              fileName: '/workspace/App.vue',
              rootDir: '/workspace',
            }),
            importAnalysis: createImportAnalysisContext(),
          }),
          importRecord: createRecord('/workspace/App.vue', './foo.ts?raw'),
          resolutionMode: 'import',
          kind: 'semantic-only',
          typeEvidence: {
            kind: 'ambient',
            modulePattern: '*?raw',
            declarationFilePaths: ['/workspace/env.d.ts'],
          },
        },
      ],
      ready: true,
    };

    const cloned = cloneProjectDependencyPreparation(preparation);

    expect(cloned).toEqual(preparation);
    const observation = cloned.observations[0]!;
    expect(observation.kind).toBe('semantic-only');
    if (observation.kind === 'semantic-only') {
      observation.typeEvidence.declarationFilePaths.push(
        '/workspace/changed.d.ts',
      );
      observation.importRecord.specifier = './changed';
    }
    expect(preparation.observations[0]).toMatchObject({
      importRecord: { specifier: './foo.ts?raw' },
      typeEvidence: { declarationFilePaths: ['/workspace/env.d.ts'] },
    });
    expect(cloned.facts[0]).not.toBe(fact);
    expect(cloned.facts[0]!.target).not.toBe(fact.target);
    expect(cloned.facts[0]!.typeEvidence).not.toBe(fact.typeEvidence);
    cloned.facts[0]!.compilationObligation!.requests[0]!.target = '/changed';
    expect(fact.compilationObligation!.requests[0]!.target).toBe(
      '/workspace/types.d.ts',
    );
    expect(
      cloned.facts[0]!.typeEvidence?.kind === 'concrete-declaration'
        ? cloned.facts[0]!.typeEvidence.managedSource?.checkerNames
        : null,
    ).not.toBe(
      fact.typeEvidence?.kind === 'concrete-declaration'
        ? fact.typeEvidence.managedSource?.checkerNames
        : null,
    );
  });

  it('preserves competing runtime/native candidates without rescuing a framework checker miss', async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(tmpdir(), 'limina-framework-miss-'),
    );
    const temporaryRoot = await realpath(temporaryDirectory);
    temporaryRoots.push(temporaryRoot);
    const fixturePath = createFixturePathResolver(temporaryRoot);
    const sourceFile = fixturePath('consumer.mts');
    const targetFile = fixturePath('candidate.ts');
    await writeFile(sourceFile, "import 'pkg/broken';\n");
    await writeFile(targetFile, 'export {};\n');
    const base = createImportAnalysisContext();
    const caches = createProjectDependencyCaches();
    const resolveCheckerImportEvidence = vi.fn((record: ImportRecord) => ({
      eligibility: { kind: 'eligible' as const },
      typeScriptResolution: createTarget(targetFile, 'typescript'),
      oxcResolvedFilePath: targetFile,
      runtimeEvidence: {
        classification: 'ordinary-module' as const,
        runtime: {
          kind: 'file' as const,
          authority: 'oxc' as const,
          filePath: targetFile,
        },
      },
      semanticEvidence: {
        framework: 'vue' as const,
        identityId: 'consumer-vue',
        provenance: 'direct-source' as const,
        resolutionMode: 'import',
        semanticSpecifier: record.specifier,
        sourceRecord: record,
        target: null,
      },
    }));
    const context = createSemanticContext({
      family: 'vue',
      fileName: sourceFile,
      rootDir: temporaryRoot,
    });
    context.vueSemanticIdentity = undefined;
    const request = {
      caches,
      context,
      importAnalysis: {
        ...base,
        collectCheckerSourceRecords: () => [
          createRecord(sourceFile, 'pkg/broken'),
        ],
        resolveCheckerImportEvidence,
      },
    };
    try {
      const first = collectProjectDependencies(request);
      const cached = collectProjectDependencies(request);
      expect(first.dependencies).toEqual([]);
      expect(cached).toEqual(first);
      expect(resolveCheckerImportEvidence).toHaveBeenCalledTimes(1);
      expect(first.failures).toEqual([]);
      expect(first.observations).toMatchObject([
        {
          evidence: {
            occurrence: { specifier: 'pkg/broken', filePath: sourceFile },
            checker: {
              kind: 'direct',
              target: null,
              typeScriptResolution: { resolvedFileName: targetFile },
              semantic: { identityId: 'consumer-vue', target: null },
            },
            runtime: {
              runtime: { kind: 'file', authority: 'oxc', filePath: targetFile },
            },
          },
        },
      ]);
    } finally {
      base.dispose?.();
    }
  });

  it.each(['local', 'persistent'] as const)(
    'preserves runtime evidence separately from a native checker miss in the %s replay',
    async (mode) => {
      const temporaryDirectory = await mkdtemp(
        path.join(tmpdir(), 'limina-observation-evidence-'),
      );
      const temporaryRoot = await realpath(temporaryDirectory);
      temporaryRoots.push(temporaryRoot);
      const fixturePath = createFixturePathResolver(temporaryRoot);
      const sourceFile = fixturePath('index.ts');
      const resourceFile = fixturePath('theme.css');
      await writeFile(sourceFile, "import './theme.css';\n");
      await writeFile(resourceFile, '.theme {}\n');
      const context = createSemanticContext({
        family: 'typescript',
        fileName: sourceFile,
        rootDir: temporaryRoot,
      });
      const isPersistent = mode === 'persistent';
      const caches = createProjectDependencyCaches(
        isPersistent ? new NativeAnalysisCache('fixture') : undefined,
      );
      const base = createImportAnalysisContext();
      const resolveCheckerImportEvidence = vi.fn(
        base.resolveCheckerImportEvidence,
      );
      const request = {
        context,
        caches,
        importAnalysis: { ...base, resolveCheckerImportEvidence },
      };
      const [first, cached] = withProjectDependencyReplay(caches, () => [
        collectProjectDependencies(request),
        collectProjectDependencies(request),
      ]);
      expect(resolveCheckerImportEvidence).toHaveBeenCalledTimes(1);
      expect(first.dependencies).toEqual([]);
      expect(first.observations).toMatchObject([
        {
          kind: 'resource',
          evidence: {
            context: { generation: 1, packageRootDir: fixturePath() },
            checker: {
              kind: 'native',
              fact: { admission: 'unresolved', resolution: { target: null } },
            },
            runtime: {
              classification: 'resource',
              runtime: {
                kind: 'file',
                authority: 'filesystem',
                filePath: resourceFile,
              },
            },
          },
        },
      ]);
      expect(cached).toEqual(first);
      const original = first.observations[0]!;
      const clone = cached.observations[0]!;
      expect(clone.evidence).not.toBe(original.evidence);
      expect(
        Reflect.set(clone.evidence.runtime!.runtime, 'filePath', '/wrong'),
      ).toBe(false);
      expect(original.evidence.runtime!.runtime).toMatchObject({
        filePath: resourceFile,
      });
      cached.observations.pop();
      expect(collectProjectDependencies(request)).toEqual(first);
      expect(resolveCheckerImportEvidence).toHaveBeenCalledTimes(
        isPersistent ? 2 : 1,
      );
      expect(caches.projectDependencyCache.size).toBe(isPersistent ? 0 : 1);
    },
  );

  it('preserves a framework resource target and provenance without fabricating runtime evidence', () => {
    const fixturePath = createFixturePathResolver('/virtual/resource-evidence');
    const sourceFile = fixturePath('App.vue');
    const targetFile = fixturePath('theme.css');
    const fact = createFact({
      record: createRecord(sourceFile, './theme.css'),
      semanticSpecifier: './theme.css',
      target: createTarget(targetFile, 'typescript'),
    });
    const analysis = withPreparedFact(fact);
    const request = {
      context: createSemanticContext({
        family: 'vue',
        fileName: sourceFile,
        rootDir: fixturePath(),
      }),
      caches: createProjectDependencyCaches(),
      importAnalysis: analysis.context,
    };
    const first = collectProjectDependencies(request);
    fact.target!.resolvedFileName = fixturePath('changed.css');
    const cached = collectProjectDependencies(request);
    expect(first.dependencies).toEqual([]);
    expect(cached.observations).toMatchObject([
      {
        kind: 'resource',
        evidence: {
          checker: {
            kind: 'framework',
            fact: {
              framework: 'vue',
              provenance: 'strict-source-map',
              resolutionMode: 'import',
              semanticSpecifier: './theme.css',
              target: { resolvedFileName: targetFile },
            },
          },
        },
      },
    ]);
    expect(cached.observations[0]!.evidence.runtime).toBeUndefined();
    expect(analysis.resolveCheckerImportEvidence).not.toHaveBeenCalled();
    expect(analysis.resolveOxcImport).not.toHaveBeenCalled();
  });

  it.each([
    'generation',
    'extensions',
    'packageRootDir',
    'conditions',
    'workspaceBoundary',
    'virtualFiles',
    'packageRoots',
  ] as const)(
    'isolates compiler and runtime evidence when %s changes',
    async (dimension) => {
      const temporaryDirectory = await mkdtemp(
        path.join(tmpdir(), 'limina-evidence-identity-'),
      );
      const temporaryRoot = await realpath(temporaryDirectory);
      temporaryRoots.push(temporaryRoot);
      const fixturePath = createFixturePathResolver(temporaryRoot);
      const sourceFile = fixturePath('index.ts');
      await writeFile(sourceFile, "import './absent';\n");
      const context = createSemanticContext({
        family: 'typescript',
        fileName: sourceFile,
        rootDir: temporaryRoot,
      });
      const changed = { ...context };
      switch (dimension) {
        case 'generation': {
          changed.generation = 2;
          break;
        }
        case 'extensions': {
          changed.extensions = ['.custom'];
          break;
        }
        case 'packageRootDir': {
          changed.packageRootDir = fixturePath('nested');
          break;
        }
        case 'conditions': {
          changed.compilerOptions = {
            ...context.compilerOptions,
            customConditions: ['development'],
          };
          break;
        }
        case 'virtualFiles': {
          changed.virtualFiles = new Map([
            [context.configPath, '{"compilerOptions":{"strict":true}}'],
          ]);
          break;
        }
        case 'packageRoots': {
          changed.packageRootByFileName = new Map([
            [sourceFile, fixturePath('nested')],
          ]);
          break;
        }
        case 'workspaceBoundary': {
          changed.workspaceSourceBoundary = createWorkspaceSourceBoundary([
            sourceFile,
            fixturePath('another-project.ts'),
          ]);
          // No default
          break;
        }
      }
      for (const collect of [
        collectProjectDependencies,
        collectRuntimeProjectDependencies,
      ]) {
        const caches = createProjectDependencyCaches();
        const importAnalysis = createImportAnalysisContext();
        const first = collect({
          context,
          caches,
          importAnalysis,
        });
        const second = collect({
          context: changed,
          caches,
          importAnalysis,
        });
        expect(first.observations[0]!.evidence.context.identity).not.toBe(
          second.observations[0]!.evidence.context.identity,
        );
        if (dimension === 'workspaceBoundary')
          expect(
            first.observations[0]!.evidence.context
              .workspaceSourceBoundaryIdentity,
          ).not.toBe(
            second.observations[0]!.evidence.context
              .workspaceSourceBoundaryIdentity,
          );
        expect(caches.projectDependencyCache.size).toBe(
          collect === collectProjectDependencies ? 2 : 0,
        );
      }
    },
  );

  it('keeps occurrence snapshots bounded when workspace membership grows', () => {
    const fixturePath = createFixturePathResolver('/virtual/large-boundary');
    const context = createSemanticContext({
      family: 'typescript',
      fileName: fixturePath('index.ts'),
      rootDir: fixturePath(),
    });
    context.workspaceSourceBoundary = createWorkspaceSourceBoundary(
      Array.from({ length: 10_000 }, (_, index) =>
        fixturePath(`package-${index}`, 'index.ts'),
      ),
    );
    const evidence = createUnobservedDependencyEvidence({
      context,
      importAnalysis: createImportAnalysisContext(),
    });
    expect(JSON.stringify(evidence).length).toBeLessThan(2048);
    expect(evidence.context.workspaceSourceBoundaryIdentity).not.toBe(
      context.workspaceSourceBoundary.identity,
    );
    expect(Object.isFrozen(evidence.context)).toBe(true);
  });

  it('never admits an unmapped generated dependency as a source edge', () => {
    const evidence = createUnobservedDependencyEvidence({
      context: createSemanticContext({
        family: 'vue',
        fileName: '/workspace/App.vue',
        rootDir: '/workspace',
      }),
      importAnalysis: createImportAnalysisContext(),
    });
    expect(
      projectDependencyCreatesSourceEdge({
        evidence,
        generatedFilePath: '/workspace/App.svelte.tsx',
        kind: 'unmapped-generated',
        semanticSpecifier: '/workspace/owned.ts',
      }),
    ).toBe(false);
  });
});
