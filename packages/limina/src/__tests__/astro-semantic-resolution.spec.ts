import type {
  AstroLanguage,
  AstroLanguagePlugin,
  AstroSemanticToolchain,
  AstroSourceScript,
  AstroUri,
  AstroVirtualCode,
  VueProjectSemanticIdentity,
} from '#checkers';
import {
  createAstroMaterializedIdentity,
  createAstroSemanticProject,
  materializeAstroSemanticProject,
} from '#checkers';
import {
  createImportAnalysisContext,
  type ImportRecord,
  type ImportResolveContextFields,
} from '#core/import-analysis/runner';
import { rm } from 'node:fs/promises';
import semver from 'semver';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { AstroSemanticContextManager } from '../core/astro-semantic/context';
import { LiminaDependencyError } from '../dependency-contract';
import { createTemporaryDirectory, writeText } from './helpers/fixture-files';
import { createFixturePathResolver } from './helpers/path';

interface FakeToolchainState {
  createLanguageService: number;
  createProgram: number;
  extraServiceScripts: boolean;
  hostError: Error | null;
  hostResolution: number;
  mismatch: boolean;
  resolvedBySpecifier: Map<string, string>;
  resolvedBySourceAndSpecifier: Map<string, string>;
  serviceScriptError: Error | null;
  toolchainResolution: number;
}

const bundlerCompilerOptions: ts.CompilerOptions = {
  moduleResolution: ts.ModuleResolutionKind.Bundler,
};
const cleanupTasks: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanupTasks.splice(0).map((cleanup) => cleanup()));
});

function frontmatter(...lines: string[]): string {
  return ['---', ...lines, '---', ''].join('\n');
}

function createFakeLanguage(options: {
  mismatch: boolean;
  plugin: AstroLanguagePlugin;
  registry: Map<AstroUri, AstroSourceScript>;
  sync: (
    id: AstroUri,
    isIncludeFsFiles: boolean,
    shouldRegister: boolean,
  ) => void;
}): AstroLanguage {
  const generatedBySource = new Map<AstroSourceScript, AstroVirtualCode>();
  return {
    maps: {
      get(_code, source) {
        return {
          *toGeneratedRange(start, end) {
            if (!options.mismatch && generatedBySource.has(source)) {
              yield [start, end, {}, {}] as const;
            }
          },
          *toSourceRange(start, end) {
            const sourceLength = source.snapshot.getLength();
            if (
              !options.mismatch &&
              generatedBySource.has(source) &&
              start >= 0 &&
              end <= sourceLength
            ) {
              yield [start, end, {}, {}] as const;
            }
          },
        };
      },
    },
    plugins: [options.plugin],
    scripts: {
      delete: (id) => options.registry.delete(id),
      get(id, isIncludeFsFiles = true, shouldRegister = true) {
        if (!options.registry.has(id)) {
          options.sync(id, isIncludeFsFiles, shouldRegister);
        }
        return options.registry.get(id);
      },
      set(id, snapshot) {
        const masked = snapshot
          .getText(0, snapshot.getLength())
          .replaceAll('---', ' '.repeat(3));
        const code = {
          id: 'tsx',
          snapshot: ts.ScriptSnapshot.fromString(
            `${masked}\nimport './synthetic-helper';\n`,
          ),
        };
        const sourceScript: AstroSourceScript = {
          generated: { languagePlugin: options.plugin, root: code },
          snapshot,
        };
        generatedBySource.set(sourceScript, code);
        options.registry.set(id, sourceScript);
        return sourceScript;
      },
    },
  };
}

function createFakeToolchain(
  state: FakeToolchainState,
): AstroSemanticToolchain {
  const plugin: AstroLanguagePlugin = {
    getLanguageId: () => 'astro',
    typescript: {
      extraFileExtensions: [
        {
          extension: 'astro',
          isMixedContent: true,
          scriptKind: ts.ScriptKind.Deferred,
        },
      ],
      getExtraServiceScripts: (fileName, root) =>
        state.extraServiceScripts
          ? [
              {
                code: root,
                extension: '.mts',
                fileName: `${fileName}.extra.mts`,
                scriptKind: ts.ScriptKind.TS,
              },
            ]
          : [],
      getServiceScript(root) {
        if (state.serviceScriptError !== null) throw state.serviceScriptError;
        return { code: root, extension: '.tsx', scriptKind: ts.ScriptKind.TSX };
      },
    },
  };
  const instrumentedTypeScript = {
    ...ts,
    createLanguageService() {
      state.createLanguageService += 1;
      throw new Error('Language Service creation is forbidden.');
    },
    createProgram() {
      state.createProgram += 1;
      throw new Error('Program creation is forbidden.');
    },
  } as unknown as typeof ts;
  return {
    adapter: { family: 'astro-7-check-0.9', kind: 'supported' },
    astroCore: { addAstroTypes() {}, getAstroLanguagePlugin: () => plugin },
    astroInstall: {
      directory: '/virtual/astro',
      version: new semver.SemVer('7.3.2'),
    },
    languageCore: {
      createLanguage: (plugins, registry, sync) =>
        createFakeLanguage({
          mismatch: state.mismatch,
          plugin: plugins[0]!,
          registry,
          sync,
        }),
      *forEachEmbeddedCode(root) {
        yield root;
      },
    },
    paths: {
      astro: '/store/astro/package.json',
      check: '/store/check/package.json',
      compiler: '/store/compiler/package.json',
      languageCore: '/store/language-core/package.json',
      languageServer: '/store/language-server/package.json',
      leafTypeScript: '/leaf/typescript/package.json',
      typeScript: '/store/typescript/package.json',
      volarKit: '/store/kit/package.json',
      volarTypeScript: '/store/volar-typescript/package.json',
      vscodeUri: '/store/vscode-uri/package.json',
    },
    sveltePlugin: { getLanguagePlugin: () => plugin },
    tsModule: instrumentedTypeScript,
    versions: {
      astro: '7.3.2',
      check: '0.9.10',
      compiler: '2.13.1',
      languageCore: '2.4.28',
      languageServer: '2.16.13',
      leafTypeScript: '6.0.3',
      typeScript: '6.0.3',
      volarKit: '2.4.28',
      volarTypeScript: '2.4.28',
    },
    volarTypeScript: {
      createLanguageServiceHost(_tsModule, _sys, _language, _asUri, host) {
        return {
          languageServiceHost: {
            ...ts.sys,
            getCompilationSettings: host.getCompilationSettings,
            getCurrentDirectory: host.getCurrentDirectory,
            getDefaultLibFileName: ts.getDefaultLibFilePath,
            getProjectReferences: host.getProjectReferences,
            getProjectVersion: host.getProjectVersion,
            getScriptFileNames: host.getScriptFileNames,
            getScriptSnapshot(): ts.IScriptSnapshot | undefined {
              return undefined;
            },
            getScriptVersion: () => '0',
            resolveModuleNameLiterals(literals, containingFile) {
              state.hostResolution += 1;
              if (state.hostError !== null) throw state.hostError;
              return literals.map((literal) => {
                const resolvedFileName =
                  state.resolvedBySourceAndSpecifier.get(
                    `${containingFile}\0${literal.text}`,
                  ) ?? state.resolvedBySpecifier.get(literal.text);
                return {
                  resolvedModule:
                    resolvedFileName === undefined
                      ? undefined
                      : {
                          extension: ts.Extension.Ts,
                          isExternalLibraryImport: false,
                          resolvedFileName,
                        },
                };
              });
            },
            useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
          },
        };
      },
    },
    vscodeUri: {
      URI: {
        file: (fileName) => ({
          fsPath: fileName,
          path: fileName,
          toString: () => `file://${fileName}`,
        }),
      },
    },
    vuePlugin: { getLanguagePlugin: () => plugin },
  };
}

function createState(): FakeToolchainState {
  return {
    createLanguageService: 0,
    createProgram: 0,
    extraServiceScripts: false,
    hostError: null,
    hostResolution: 0,
    mismatch: false,
    resolvedBySourceAndSpecifier: new Map(),
    resolvedBySpecifier: new Map(),
    serviceScriptError: null,
    toolchainResolution: 0,
  };
}

function createRecord(
  filePath: string,
  source: string,
  specifier: string,
  occurrence = 0,
): ImportRecord {
  const token = `'${specifier}'`;
  let sourceStart = -1;
  for (let index = 0; index <= occurrence; index += 1) {
    sourceStart = source.indexOf(token, sourceStart + 1);
  }
  return {
    domain: 'astro-frontmatter',
    filePath,
    kind: 'static',
    line: 2,
    locator: {
      occurrence,
      sourceEnd: sourceStart + specifier.length + 2,
      sourceStart,
    },
    specifier,
  };
}

function createTestAstroSemanticProject(options: {
  analysisGeneration: number;
  checkerExtensions?: readonly string[];
  compilerOptions?: ts.CompilerOptions;
  configContentHash?: string;
  configPath: string;
  fileNames: readonly string[];
  onReadSnapshot?: () => void;
  packageRootDir: string;
  projectFingerprint?: string;
}) {
  return createAstroSemanticProject({
    analysisGeneration: options.analysisGeneration,
    configPath: options.configPath,
    packageRootDir: options.packageRootDir,
    projectFingerprint: options.projectFingerprint ?? options.configPath,
    readSnapshot: () => {
      options.onReadSnapshot?.();
      return {
        checkerExtensions: options.checkerExtensions ?? [],
        compilerOptions: options.compilerOptions ?? {},
        configClosure: [
          {
            contentHash: options.configContentHash ?? 'fixture-config',
            filePath: options.configPath,
          },
        ],
        fileNames: options.fileNames,
        projectReferences: undefined,
      };
    },
  });
}

async function setupAstroScenario(options: {
  analysisGeneration: number;
  checkerExtensions?: readonly string[];
  compilerOptions?: ts.CompilerOptions;
  emptyFiles?: readonly string[];
  extraFiles?: Record<string, string>;
  extraServiceScripts?: boolean;
  mismatch?: boolean;
  onReadSnapshot?: () => void;
  resolutions?: Record<string, string>;
  source?: string;
  specifier?: string;
  toolchainError?: Error;
}) {
  const rootDirectory = await createTemporaryDirectory(
    'limina-astro-semantic-',
  );
  cleanupTasks.push(() => rm(rootDirectory, { force: true, recursive: true }));
  const fixturePath = createFixturePathResolver(rootDirectory);
  const fixture = { path: fixturePath, rootDir: rootDirectory };
  const state = createState();
  state.mismatch = options.mismatch === true;
  state.extraServiceScripts = options.extraServiceScripts === true;
  const toolchain = createFakeToolchain(state);
  const metrics: { count?: number; kind?: string; name: string }[] = [];
  const recorder = {
    record: (measurement: { count?: number; kind?: string; name: string }) => {
      metrics.push(measurement);
    },
  };
  const manager = new AstroSemanticContextManager({
    metrics: recorder,
    resolveToolchain: () => {
      state.toolchainResolution += 1;
      if (options.toolchainError !== undefined) throw options.toolchainError;
      return toolchain;
    },
  });
  cleanupTasks.push(async () => manager.dispose());
  const context = createImportAnalysisContext({
    astroSemanticContexts: manager,
    metrics: recorder,
    projectRootDir: rootDirectory,
  });
  cleanupTasks.push(async () => context.dispose?.());

  const defaultSpecifier = options.specifier ?? './target.ts';
  const source = options.source ?? frontmatter(`import '${defaultSpecifier}';`);
  const sourceFile = fixturePath('src', 'entry.astro');
  const extraEntries: readonly (readonly [string, string])[] = [
    ...(options.emptyFiles ?? []).map(
      (relativePath) =>
        [fixturePath(...relativePath.split('/')), 'export {};\n'] as const,
    ),
    ...Object.entries(options.extraFiles ?? {}).map(
      ([relativePath, text]) =>
        [fixturePath(...relativePath.split('/')), text] as const,
    ),
  ];
  await Promise.all([
    writeText(
      fixturePath('tsconfig.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'Bundler' } }),
    ),
    writeText(sourceFile, source),
    ...extraEntries.map(([filePath, text]) => writeText(filePath, text)),
  ]);
  const resolutionEntries = Object.entries(options.resolutions ?? {});
  for (const [specifier, relativePath] of resolutionEntries) {
    state.resolvedBySpecifier.set(
      specifier,
      fixturePath(...relativePath.split('/')),
    );
  }

  const compilerOptions = options.compilerOptions ?? {};
  const fileNames = [sourceFile, ...extraEntries.map(([filePath]) => filePath)];
  const createProject = (analysisGeneration = options.analysisGeneration) =>
    createTestAstroSemanticProject({
      analysisGeneration,
      compilerOptions,
      configPath: fixturePath('tsconfig.json'),
      fileNames,
      packageRootDir: rootDirectory,
      ...(options.checkerExtensions !== undefined && {
        checkerExtensions: options.checkerExtensions,
      }),
      ...(options.onReadSnapshot !== undefined && {
        onReadSnapshot: options.onReadSnapshot,
      }),
    });
  const project = createProject();
  const createResolveContext = (
    targetProject = project,
    overrides: Partial<ImportResolveContextFields> = {},
  ): ImportResolveContextFields => ({
    astroSemanticProject: targetProject,
    checkerPresets: ['astro'],
    configPath: targetProject.seed.configPath,
    extensions: ['.astro'],
    semanticFamily: 'astro',
    ...overrides,
  });
  const resolveOxc = () =>
    context.resolveOxcImport(
      defaultSpecifier,
      sourceFile,
      compilerOptions,
      createResolveContext(),
    );
  const resolveImport = (
    specifier = defaultSpecifier,
    resolveOptions: {
      occurrence?: number;
      overrides?: Partial<ImportResolveContextFields>;
      project?: typeof project;
    } = {},
  ) =>
    context.resolveCheckerImportEvidence(
      createRecord(sourceFile, source, specifier, resolveOptions.occurrence),
      sourceFile,
      compilerOptions,
      createResolveContext(resolveOptions.project, resolveOptions.overrides),
    );
  const metricsNamed = (name: string) =>
    metrics.filter((measurement) => measurement.name === name);
  return {
    context,
    createProject,
    createResolveContext,
    fixture,
    metrics,
    metricsNamed,
    project,
    resolveImport,
    resolveOxc,
    sourceFile,
    state,
  };
}

it('keeps config closure out of the seed and includes it only in materialized identity', () => {
  let snapshotReads = 0;
  const createProject = (configContentHash: string) =>
    createTestAstroSemanticProject({
      analysisGeneration: 1,
      checkerExtensions: ['.astro'],
      compilerOptions: { strict: true },
      configContentHash,
      configPath: '/workspace/tsconfig.json',
      fileNames: ['/workspace/src/Page.astro'],
      onReadSnapshot: () => {
        snapshotReads += 1;
      },
      packageRootDir: '/workspace',
      projectFingerprint: 'project-fingerprint',
    });
  const firstProject = createProject('first');
  const secondProject = createProject('second');

  expect(snapshotReads).toBe(0);
  expect(firstProject.seed).not.toHaveProperty('configClosure');
  expect(firstProject.seed.id).toBe(secondProject.seed.id);

  const toolchain = createFakeToolchain(createState());
  const first = materializeAstroSemanticProject(firstProject, toolchain);
  const second = materializeAstroSemanticProject(secondProject, toolchain);

  expect(snapshotReads).toBe(2);
  expect(first.snapshot.configClosure).toEqual([
    { contentHash: 'first', filePath: '/workspace/tsconfig.json' },
  ]);
  expect(
    createAstroMaterializedIdentity({ project: first, toolchain }),
  ).not.toBe(createAstroMaterializedIdentity({ project: second, toolchain }));
});

describe('Astro bounded semantic resolution', () => {
  it('rejects detached mapped syntax when Compiler inventory is unavailable', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 1,
      compilerOptions: bundlerCompilerOptions,
      emptyFiles: ['src/target.d.ts'],
      resolutions: { './target.d.ts': 'src/target.d.ts' },
      specifier: './target.d.ts',
    });
    const preparation = scenario.context.prepareCheckerSemanticDependencies({
      context: scenario.createResolveContext(scenario.project, {
        resolverConfigPath: scenario.project.seed.configPath,
      }),
      filePath: scenario.sourceFile,
    });
    expect(preparation).toMatchObject({
      kind: 'unsupported',
      reason: expect.stringContaining('Language Service creation is forbidden'),
      stage: 'service-script-materialization',
    });
  });

  it.each([
    ['./target.astro', 'checker-source'],
    ['./target.svelte', 'checker-source'],
    ['./target.vue', 'checker-source'],
    ['./target.tsx', 'typescript'],
  ] as const)(
    'confirms %s through Astro authority and preserves target ownership',
    async (specifier, resolvedBy) => {
      const targetName = specifier.slice(2);
      const targetRelativePath = `src/${targetName}`;
      const scenario = await setupAstroScenario({
        analysisGeneration: 3,
        checkerExtensions: ['.vue'],
        compilerOptions: bundlerCompilerOptions,
        extraFiles: { [targetRelativePath]: 'export default {};\n' },
        resolutions: { [specifier]: targetRelativePath },
        source: frontmatter(`import target from '${specifier}';`),
      });
      const evidence = scenario.resolveImport(specifier, {
        overrides: {
          extensions: ['.astro', '.svelte', '.vue'],
          resolverConfigPath: scenario.project.seed.configPath,
        },
      });
      expect(evidence.semanticFailure).toBeUndefined();
      expect(evidence.semanticEvidence?.framework).toBe('astro');
      expect(evidence.typeScriptResolution).toMatchObject({
        resolvedBy,
        resolvedFileName: scenario.fixture.path('src', targetName),
      });
    },
  );

  it('keeps Astro authority for an Astro record even when a Vue profile claims the same source file', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 4,
      checkerExtensions: ['.vue'],
      compilerOptions: bundlerCompilerOptions,
      extraFiles: { 'src/target.vue': '<template />\n' },
      resolutions: { './target.vue': 'src/target.vue' },
      specifier: './target.vue',
    });
    const vueSemanticIdentity = {
      id: 'must-not-run-vue-semantics',
      profilesByFileName: new Map([[scenario.sourceFile, {}]]),
    } as unknown as VueProjectSemanticIdentity;
    const evidence = scenario.resolveImport('./target.vue', {
      overrides: {
        checkerPresets: ['vue-tsc'],
        extensions: ['.astro', '.vue'],
        resolverConfigPath: scenario.project.seed.configPath,
        vueSemanticIdentity,
      },
    });
    expect(evidence.semanticFailure).toBeUndefined();
    expect(evidence.semanticEvidence?.framework).toBe('astro');
    expect(evidence.typeScriptResolution?.resolvedFileName).toBe(
      scenario.fixture.path('src', 'target.vue'),
    );
  });

  it('preserves the stable owner/version identity of toolchain failures', async () => {
    const toolchainError = new LiminaDependencyError({
      failureKind: 'missing',
      message: 'Missing Astro semantic toolchain dependency: typescript',
      ownership: 'checker-toolchain',
      packageName: 'typescript',
      scope: JSON.stringify({ name: '@astrojs/check', version: '0.9.10' }),
    });
    const scenario = await setupAstroScenario({
      analysisGeneration: 9,
      toolchainError,
    });
    const evidence = scenario.resolveImport();
    expect(evidence.semanticFailure).toMatchObject({
      framework: 'astro',
      scopeIdentity: toolchainError.issueIdentity,
      stage: 'toolchain-resolution',
    });
    expect(evidence.semanticFailure?.scopeIdentity).not.toContain(
      scenario.fixture.rootDir,
    );
  });

  it('uses pre-semantic eligibility and never materializes query-free resource input', async () => {
    let snapshotReads = 0;
    const scenario = await setupAstroScenario({
      analysisGeneration: 1,
      onReadSnapshot: () => {
        snapshotReads += 1;
      },
      specifier: './theme.css',
    });
    const evidence = scenario.resolveImport();
    expect(evidence.semanticEvidence).toBeUndefined();
    expect(evidence.runtimeEvidence.classification).toBe('resource');
    expect(scenario.state.toolchainResolution).toBe(0);
    expect(scenario.state.hostResolution).toBe(0);
    expect(snapshotReads).toBe(0);
    expect(scenario.metricsNamed('astro-context-materialize')).toHaveLength(0);
  });

  it.each([
    { resolved: false, specifier: './target?x' },
    { resolved: true, specifier: './target?x' },
    { resolved: false, specifier: './theme.css?inline' },
    { resolved: false, specifier: './target.ts#fragment' },
  ])(
    'hands the complete specifier $specifier to the Astro checker (resolved=$resolved)',
    async ({ resolved, specifier }) => {
      const scenario = await setupAstroScenario({
        analysisGeneration: 2,
        compilerOptions: bundlerCompilerOptions,
        emptyFiles: ['src/target.ts'],
        ...(resolved && { resolutions: { [specifier]: 'src/target.ts' } }),
        specifier,
      });
      const evidence = scenario.resolveImport(specifier, {
        overrides: { resolverConfigPath: scenario.project.seed.configPath },
      });
      expect(scenario.state.hostResolution).toBe(1);
      expect(evidence.semanticFailure).toBeUndefined();
      expect(evidence.semanticEvidence?.framework).toBe('astro');
      expect(evidence.semanticEvidence?.semanticSpecifier).toBe(specifier);
      // The checker's actual result is accepted either way; Limina neither
      // strips the query to find target.ts nor invents a resource.
      expect(evidence.typeScriptResolution?.resolvedFileName ?? null).toBe(
        resolved ? scenario.fixture.path('src', 'target.ts') : null,
      );
      expect(evidence.runtimeEvidence.classification).not.toBe('resource');
    },
  );

  it('ignores synthetic imports, caches by full locator, and creates no LS or Program', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 5,
      compilerOptions: bundlerCompilerOptions,
      emptyFiles: ['src/target.ts'],
      resolutions: { './target.ts': 'src/target.ts' },
    });
    const first = scenario.resolveImport();
    const second = scenario.resolveImport();
    expect(first.semanticFailure).toBeUndefined();
    expect(second.typeScriptResolution).toEqual(first.typeScriptResolution);
    expect(scenario.state.hostResolution).toBe(1);
    expect(scenario.state.createLanguageService).toBe(0);
    expect(scenario.state.createProgram).toBe(0);
    expect(scenario.metricsNamed('oxc-resolution')).toHaveLength(0);
    expect(scenario.metricsNamed('astro-candidate-count')[0]?.count).toBe(1);
    expect(
      scenario.metricsNamed('astro-semantic-host-resolution')[0]?.count,
    ).toBe(1);
  });

  it('treats an unresolved semantic target as module-not-found instead of a tooling failure', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 6,
      specifier: './missing.ts',
    });
    const evidence = scenario.resolveImport();
    expect(evidence.semanticFailure).toBeUndefined();
    expect(evidence.semanticEvidence?.target).toBeNull();
    expect(evidence.typeScriptResolution).toBeNull();
    expect(scenario.state.hostResolution).toBe(1);
  });

  it('does not replace an unresolved Astro semantic target with Oxc evidence', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 6,
      emptyFiles: ['src/target.ts'],
    });
    expect(scenario.resolveOxc()).toBe(
      scenario.fixture.path('src', 'target.ts'),
    );
    const evidence = scenario.resolveImport();
    expect(evidence.oxcResolvedFilePath).toBeNull();
    expect(evidence.semanticFailure).toBeUndefined();
    expect(evidence.semanticEvidence?.target).toBeNull();
    expect(evidence.typeScriptResolution).toBeNull();
  });

  it('uses the Astro semantic target when Oxc resolves a competing file', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 6,
      emptyFiles: ['src/target.ts', 'src/semantic.ts'],
      resolutions: { './target.ts': 'src/semantic.ts' },
    });
    expect(scenario.resolveOxc()).toBe(
      scenario.fixture.path('src', 'target.ts'),
    );
    const evidence = scenario.resolveImport();
    expect(evidence.oxcResolvedFilePath).toBeNull();
    expect(evidence.typeScriptResolution?.resolvedFileName).toBe(
      scenario.fixture.path('src', 'semantic.ts'),
    );
  });

  it('asks Astro about an extensionless request even when Oxc finds a resource', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 6,
      specifier: './card',
      extraFiles: {
        'src/card/package.json': JSON.stringify({ main: './style.css' }),
        'src/card/style.css': '.card {}',
      },
    });
    expect(scenario.resolveOxc()).toBe(
      scenario.fixture.path('src', 'card', 'style.css'),
    );
    const evidence = scenario.resolveImport();
    expect(scenario.state.hostResolution).toBe(1);
    expect(evidence.semanticEvidence?.semanticSpecifier).toBe('./card');
    expect(evidence.typeScriptResolution).toBeNull();
  });

  it.each([
    ['service-script-materialization', 'serviceScriptError'],
    ['module-resolution', 'hostError'],
  ] as const)(
    'fails closed at %s when the semantic adapter throws',
    async (stage, failureField) => {
      const scenario = await setupAstroScenario({
        analysisGeneration: 9,
        emptyFiles: ['src/target.ts'],
      });
      scenario.state[failureField] = new Error(`${stage} fixture failure`);
      expect(scenario.resolveOxc()).toBe(
        scenario.fixture.path('src', 'target.ts'),
      );
      const evidence = scenario.resolveImport();
      expect(evidence.typeScriptResolution).toBeNull();
      expect(evidence.semanticFailure).toMatchObject({
        framework: 'astro',
        stage,
      });
    },
  );

  it('fails closed when primary and extra service scripts disagree', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 7,
      emptyFiles: ['src/primary.ts', 'src/extra.ts'],
      extraServiceScripts: true,
    });
    scenario.state.resolvedBySourceAndSpecifier.set(
      `${scenario.sourceFile}\0./target.ts`,
      scenario.fixture.path('src', 'primary.ts'),
    );
    scenario.state.resolvedBySourceAndSpecifier.set(
      `${scenario.sourceFile}.extra.mts\0./target.ts`,
      scenario.fixture.path('src', 'extra.ts'),
    );
    const evidence = scenario.resolveImport();
    expect(evidence.semanticFailure).toMatchObject({
      framework: 'astro',
      stage: 'source-map-mismatch',
    });
    expect(scenario.state.hostResolution).toBe(2);
    expect(
      scenario
        .metricsNamed('astro-semantic-failure')
        .some((measurement) => measurement.kind === 'source-map-mismatch'),
    ).toBe(true);
  });

  it('reuses one materialized context across distinct records and invalidates it by generation', async () => {
    let snapshotReads = 0;
    const scenario = await setupAstroScenario({
      analysisGeneration: 10,
      emptyFiles: ['src/first.ts', 'src/second.ts'],
      onReadSnapshot: () => {
        snapshotReads += 1;
      },
      resolutions: {
        './first.ts': 'src/first.ts',
        './second.ts': 'src/second.ts',
      },
      source: frontmatter("import './first.ts';", "import './second.ts';"),
    });
    scenario.resolveImport('./first.ts');
    scenario.resolveImport('./second.ts');
    scenario.resolveImport('./first.ts', {
      project: scenario.createProject(11),
    });

    expect(snapshotReads).toBe(2);
    expect(scenario.state.hostResolution).toBe(3);
    expect(scenario.metricsNamed('astro-context-materialize')).toHaveLength(2);
    expect(scenario.metricsNamed('astro-context-reuse')).toHaveLength(1);
    expect(scenario.metricsNamed('astro-context-dispose')).toHaveLength(1);
  });

  it('keys repeated specifiers by occurrence and full locator', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 12,
      extraFiles: { 'src/target.ts': 'export const value = 1;\n' },
      resolutions: { './target.ts': 'src/target.ts' },
      source: frontmatter(
        "import './target.ts';",
        "export { value } from './target.ts';",
      ),
    });
    for (const occurrence of [0, 1, 0, 1]) {
      const evidence = scenario.resolveImport('./target.ts', { occurrence });
      expect(evidence.semanticEvidence?.sourceRecord.locator.occurrence).toBe(
        occurrence,
      );
    }
    expect(scenario.state.hostResolution).toBe(2);
  });

  it('reports source-map-mismatch only when the real ImportRecord is unprovable', async () => {
    const scenario = await setupAstroScenario({
      analysisGeneration: 8,
      mismatch: true,
    });
    const evidence = scenario.resolveImport();
    expect(evidence.semanticFailure).toMatchObject({
      framework: 'astro',
      stage: 'source-map-mismatch',
    });
    expect(scenario.state.hostResolution).toBe(0);
    expect(evidence.semanticFailure?.scopeIdentity).not.toContain(
      scenario.fixture.rootDir,
    );
  });
});
