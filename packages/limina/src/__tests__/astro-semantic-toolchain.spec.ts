import { createAstroSemanticProject } from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import {
  type AstroTestPackage,
  readAstroTestToolchain,
} from '@limina/gates/test-support/astro-toolchain';
import {
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveAstroSemanticAdapter,
  resolveAstroSemanticToolchain,
} from '../checker/astro-semantic-toolchain';
import { isRunSourceCheck } from '../commands/source';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { EvidenceScope } from '../core/analysis-cache/evidence-scope';
import {
  observeFrameworkTools,
  readFrameworkTools,
} from '../core/analysis-cache/framework-tools';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { openStoredAnalysisSnapshot } from '../core/analysis-cache/snapshot-paged-reader';
import { isUnchangedCache } from '../core/analysis-cache/snapshot-records';
import { parseAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import {
  ANALYSIS_STORAGE,
  encodeAnalysisBlocks,
} from '../core/analysis-cache/snapshot-shards';
import { AstroSemanticContextManager } from '../core/astro-semantic/context';
import {
  prepareAstroSemanticDependencies,
  prepareAstroSemanticDependenciesWithManager,
} from '../core/astro-semantic/preparation';
import { prewarmAstroRuntimeQueries } from '../core/astro-semantic/prewarm';
import { createAnalysisProviders } from '../core/index';
import {
  createWorkspaceSourceBoundary,
  createWorkspaceSourceBoundaryFromProjects,
} from '../core/typescript-semantic/workspace-source-boundary';
import { LiminaDependencyError } from '../dependency-contract';
import { LiminaPreflightManager } from '../preflight/manager';
import type { SourceCheckIssue } from '../source-check/report';
import { subscribeToolchainResolved } from '../utils/toolchain-observation';
import { roundTripAnalysisSnapshot } from './helpers/analysis-snapshot';
import { createTemporaryDirectory, writeText } from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

interface ToolchainFixtureOptions {
  astro2tsxBackend?: boolean;
  astro2tsxDynamicImport?: boolean;
  astro2tsxVersion?: string;
  brokenAstro2Tsx?: boolean;
  brokenAstroCore?: boolean;
  brokenCompilerSync?: boolean;
  declareBothTransforms?: boolean;
  declareCheck?: boolean;
  declareLanguageServer?: boolean;
  declareTransform?: boolean;
  languageServerVersion?: string;
  missingAstroCore?: boolean;
  selfContainedTypeScript?: boolean;
  selfHostedAstro?: boolean;
  versionlessLeaf?: boolean;
  volarVersion?: string;
}

interface ManifestOptions {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  exports?: Record<string, string>;
  main?: string;
  name: string;
  peerDependencies?: Record<string, string>;
  type?: 'commonjs' | 'module';
  version?: string;
}

const requireFromTest = createRequire(import.meta.url);
const liminaPackageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const languagePluginBody =
  '{ getLanguageId() {}, createVirtualCode() {}, typescript: { extraFileExtensions: [], getServiceScript() {} } }';
const pinnedAdapterVersions = {
  check: '0.9.10',
  compiler: '2.13.1',
  languageCore: '2.4.28',
  languageServer: '2.16.13',
  volarKit: '2.4.28',
  volarTypeScript: '2.4.28',
} as const;
const baseAdapterVersions = {
  astro: '7.3.2',
  ...pinnedAdapterVersions,
  leafTypeScript: '6.0.3',
  typeScript: '6.0.3',
} as const;
const astro2TsxBaseAdapterVersions = {
  astro: '7.3.2',
  astro2tsx: '0.1.6',
  check: '0.9.12',
  languageCore: '2.4.33',
  languageServer: '2.17.3',
  leafTypeScript: '6.0.3',
  typeScript: '6.0.3',
  volarKit: '2.4.33',
  volarTypeScript: '2.4.33',
} as const;

const disposers: (() => void)[] = [];
const directoryCleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0).toReversed()) dispose();
  await Promise.all(directoryCleanups.splice(0).map((cleanup) => cleanup()));
});

function createContextManager(): AstroSemanticContextManager {
  const manager = new AstroSemanticContextManager();
  disposers.push(() => manager.dispose());
  return manager;
}

async function createTemporaryFixtureRoot(prefix: string) {
  const rootDirectory = await createTemporaryDirectory(prefix);
  directoryCleanups.push(() =>
    rm(rootDirectory, { force: true, recursive: true }),
  );
  return {
    path: createFixturePathResolver(rootDirectory),
    rootDir: rootDirectory,
  };
}

async function writeFixtureFiles(
  fixturePath: (...segments: string[]) => string,
  files: Record<string, string>,
): Promise<void> {
  await Promise.all(
    Object.entries(files).map(([relativePath, text]) =>
      writeText(fixturePath(...relativePath.split('/')), text),
    ),
  );
}

function manifest(options: ManifestOptions): string {
  return `${JSON.stringify({ main: 'index.cjs', ...options })}\n`;
}

function createPackageFiles(
  directory: string,
  manifestOptions: ManifestOptions,
  indexSource = 'module.exports = {};\n',
): Record<string, string> {
  return {
    [`${directory}/index.cjs`]: indexSource,
    [`${directory}/package.json`]: manifest(manifestOptions),
  };
}

async function linkInstalledPackage(
  rootDirectory: string,
  installedName: string,
  packageName: string,
): Promise<void> {
  const segments = packageName.split('/');
  const packageBaseName = segments.pop()!;
  const targetDirectory = path.join(rootDirectory, 'node_modules', ...segments);
  await mkdir(targetDirectory, { recursive: true });
  await symlink(
    path.join(liminaPackageRoot, 'node_modules', ...installedName.split('/')),
    path.join(targetDirectory, packageBaseName),
    'junction',
  );
}

async function createInstalledToolchainFixture(
  astroInstalledName: AstroTestPackage = 'astro',
) {
  const fixture = await createTemporaryFixtureRoot(
    'limina-installed-astro-toolchain-',
  );
  await writeText(
    path.join(fixture.rootDir, 'package.json'),
    manifest({
      dependencies: readAstroTestToolchain(requireFromTest, astroInstalledName)
        .dependencies,
      name: 'installed-toolchain-fixture',
      version: '1.0.0',
    }),
  );
  await Promise.all([
    linkInstalledPackage(fixture.rootDir, '@astrojs/check', '@astrojs/check'),
    linkInstalledPackage(fixture.rootDir, astroInstalledName, 'astro'),
    linkInstalledPackage(fixture.rootDir, 'typescript', 'typescript'),
  ]);
  return fixture;
}

async function createScriptReadContext() {
  const fixture = await createInstalledToolchainFixture();
  const manager = createContextManager();
  const project = (analysisGeneration: number) =>
    createAstroSemanticProject({
      analysisGeneration,
      configPath: fixture.path('tsconfig.json'),
      packageRootDir: fixture.rootDir,
      projectFingerprint: 'script-reads',
      readSnapshot: () => ({
        checkerExtensions: ['.astro'],
        compilerOptions: { types: [] },
        configClosure: [],
        fileNames: [fixture.path('src/Entry.astro')],
        projectReferences: undefined,
      }),
    });
  return { ...fixture, manager, project };
}

function readSnapshotText(
  context: ReturnType<AstroSemanticContextManager['acquire']>,
  filePath: string,
): string | undefined {
  const snapshot = context.language.scripts.get(
    context.asUri(filePath),
  )?.snapshot;
  return snapshot?.getText(0, snapshot.getLength());
}

function countReadCalls(
  calls: readonly (readonly unknown[])[],
  filePath: string,
): number {
  return calls.filter(([fileName]) => fileName === filePath).length;
}

async function createToolchainFixture(options: ToolchainFixtureOptions = {}) {
  const fixture = await createTemporaryFixtureRoot('limina-astro-toolchain-');
  const isAstro2TsxBackend = options.astro2tsxBackend === true;
  const checkVersion = isAstro2TsxBackend ? '0.9.12' : '0.9.10';
  const languageServerVersion =
    options.languageServerVersion ??
    (isAstro2TsxBackend ? '2.17.3' : '2.16.13');
  const astro2tsxVersion = options.astro2tsxVersion ?? '0.1.6';
  const volarVersion =
    options.volarVersion ?? (isAstro2TsxBackend ? '2.4.33' : '2.4.28');
  const typeScriptShimSource =
    options.selfContainedTypeScript === true
      ? 'module.exports = { createModuleResolutionCache() {}, createSourceFile() {}, getModeForUsageLocation() {}, parseJsonSourceFileConfigFileContent() {}, readJsonConfigFile() {}, sys: { readFile() {} } };\n'
      : `module.exports = require(${JSON.stringify(requireFromTest.resolve('typescript'))});\n`;
  const typeScriptManifest: ManifestOptions = {
    name: 'typescript',
    version: '6.0.3',
  };
  const checkDirectory = 'node_modules/@astrojs/check';
  const languageServerDirectory = `${checkDirectory}/node_modules/@astrojs/language-server`;
  const kitDirectory = `${languageServerDirectory}/node_modules/@volar/kit`;
  const astro2tsxDirectory = `${languageServerDirectory}/node_modules/@astrojs/astro2tsx`;
  const wasmRuntimeDirectory = `${astro2tsxDirectory}/node_modules/@napi-rs/wasm-runtime`;
  const languageServerDependencies: Record<string, string> = {
    ...(options.declareTransform !== false &&
      (isAstro2TsxBackend || options.declareBothTransforms === true) && {
        '@astrojs/astro2tsx': astro2tsxVersion,
      }),
    ...(options.declareTransform !== false &&
      (!isAstro2TsxBackend || options.declareBothTransforms === true) && {
        '@astrojs/compiler': '2.13.1',
      }),
    '@volar/kit': volarVersion,
    '@volar/language-core': volarVersion,
    'vscode-uri': isAstro2TsxBackend ? '3.2.0' : '3.1.0',
  };
  await writeFixtureFiles(fixture.path, {
    'package.json': manifest({
      dependencies: {
        ...(options.selfHostedAstro !== true && { astro: '7.3.2' }),
        ...(options.declareCheck !== false && {
          '@astrojs/check': checkVersion,
        }),
        ...(options.declareLanguageServer === false && {
          '@astrojs/language-server': languageServerVersion,
        }),
        typescript: '6.0.3',
      },
      name: options.selfHostedAstro === true ? 'astro' : 'fixture',
      version:
        options.selfHostedAstro === true
          ? '7.3.2'
          : options.versionlessLeaf
            ? undefined
            : '1.0.0',
    }),
    ...(options.selfHostedAstro !== true && {
      'node_modules/astro/package.json': manifest({
        name: 'astro',
        version: '7.3.2',
      }),
    }),
    ...createPackageFiles(
      'node_modules/typescript',
      typeScriptManifest,
      typeScriptShimSource,
    ),
    ...createPackageFiles(checkDirectory, {
      dependencies:
        options.declareLanguageServer === false
          ? {}
          : { '@astrojs/language-server': languageServerVersion },
      name: '@astrojs/check',
      peerDependencies: { typescript: '^5.0.0 || ^6.0.0' },
      version: checkVersion,
    }),
    ...createPackageFiles(
      `${checkDirectory}/node_modules/typescript`,
      typeScriptManifest,
      typeScriptShimSource,
    ),
    ...createPackageFiles(languageServerDirectory, {
      dependencies: languageServerDependencies,
      name: '@astrojs/language-server',
      version: languageServerVersion,
    }),
    ...(options.missingAstroCore !== true && {
      [`${languageServerDirectory}/dist/core/index.js`]:
        options.brokenAstroCore === true
          ? 'module.exports = { addAstroTypes() {} };\n'
          : `module.exports = { addAstroTypes() {}, getAstroLanguagePlugin() { return ${languagePluginBody}; } };\n`,
    }),
    [`${languageServerDirectory}/dist/core/vue.js`]: `module.exports = { getVueLanguagePlugin() { return ${languagePluginBody}; } };\n`,
    [`${languageServerDirectory}/dist/core/svelte.js`]: `module.exports = { getSvelteLanguagePlugin() { return ${languagePluginBody}; } };\n`,
    ...((!isAstro2TsxBackend || options.declareBothTransforms === true) && {
      ...createPackageFiles(
        `${languageServerDirectory}/node_modules/@astrojs/compiler`,
        {
          exports: { '.': './index.cjs', './sync': './sync.cjs' },
          name: '@astrojs/compiler',
          version: '2.13.1',
        },
      ),
      [`${languageServerDirectory}/node_modules/@astrojs/compiler/sync.cjs`]:
        options.brokenCompilerSync === true
          ? 'module.exports = {};\n'
          : 'module.exports = { convertToTSX() {} };\n',
    }),
    ...((isAstro2TsxBackend || options.declareBothTransforms === true) && {
      [`${astro2tsxDirectory}/package.json`]: manifest({
        dependencies: { '@napi-rs/wasm-runtime': '1.2.7' },
        main: 'index.js',
        name: '@astrojs/astro2tsx',
        type: 'module',
        version: astro2tsxVersion,
      }),
      [`${astro2tsxDirectory}/index.js`]:
        options.brokenAstro2Tsx === true
          ? 'export const other = 1;\n'
          : options.astro2tsxDynamicImport === true
            ? 'export async function load() { return import("@napi-rs/wasm-runtime"); }\nexport function convertToTsx() { return {}; }\n'
            : 'import { runtimeMarker } from "@napi-rs/wasm-runtime";\nexport function convertToTsx() { return { runtimeMarker }; }\n',
      [`${astro2tsxDirectory}/astro2tsx.wasm32-wasi.wasm`]: 'fake-wasm',
      [`${wasmRuntimeDirectory}/package.json`]: manifest({
        exports: { '.': './runtime.js' },
        main: 'runtime.js',
        name: '@napi-rs/wasm-runtime',
        type: 'module',
        version: '1.2.7',
      }),
      [`${wasmRuntimeDirectory}/runtime.js`]:
        'export { marker as runtimeMarker } from "./helper.js";\n',
      [`${wasmRuntimeDirectory}/helper.js`]: 'export const marker = 1;\n',
    }),
    ...createPackageFiles(
      `${languageServerDirectory}/node_modules/@volar/language-core`,
      {
        exports: { '.': './index.cjs' },
        name: '@volar/language-core',
        version: volarVersion,
      },
      'module.exports = { createLanguage() {}, forEachEmbeddedCode() {} };\n',
    ),
    ...createPackageFiles(kitDirectory, {
      dependencies: { '@volar/typescript': volarVersion },
      name: '@volar/kit',
      peerDependencies: { typescript: '*' },
      version: volarVersion,
    }),
    ...createPackageFiles(
      `${kitDirectory}/node_modules/typescript`,
      typeScriptManifest,
      typeScriptShimSource,
    ),
    ...createPackageFiles(
      `${kitDirectory}/node_modules/@volar/typescript`,
      { name: '@volar/typescript', version: volarVersion },
      'module.exports = { createLanguageServiceHost() {} };\n',
    ),
    ...createPackageFiles(
      `${languageServerDirectory}/node_modules/vscode-uri`,
      {
        ...(isAstro2TsxBackend && { exports: { '.': './index.cjs' } }),
        name: 'vscode-uri',
        version: isAstro2TsxBackend ? '3.2.0' : '3.1.0',
      },
      'module.exports = { URI: { file(value) { return { fsPath: value, path: value, toString() { return value; } }; } } };\n',
    ),
  });
  return fixture;
}

describe('Astro context script reads', () => {
  it('keeps first-read observations eligible for later drift rejection', async () => {
    const fixture = await createScriptReadContext();
    const file = fixture.path('src/Entry.astro');
    await writeText(file, '<div>before</div>');
    const inputs = new EpochInputs();
    const context = inputs.run(() =>
      fixture.manager.acquire(fixture.project(1)),
    );
    const uri = context.asUri(file);
    const snapshot = inputs.run(() =>
      context.language.scripts.get(uri),
    )?.snapshot;
    expect(snapshot).toBeDefined();
    await writeText(file, '<div>changed</div>');
    expect(context.language.scripts.get(uri)?.snapshot).toBe(snapshot);
    await expect(inputs.assertStable()).rejects.toThrow(
      AnalysisInputDriftError,
    );
  });

  it('reuses successful text including empty scripts while keeping generated Astro scripts', async () => {
    const fixture = await createScriptReadContext();
    const files = {
      'src/Entry.astro': '---\nconst value = 1;\n---\n<div>{value}</div>',
      'src/empty.ts': '',
      'src/value.ts': 'export const value = 1;',
    };
    await writeFixtureFiles(fixture.path, files);
    const toolchain = resolveAstroSemanticToolchain(fixture.rootDir);
    const reader = vi.spyOn(toolchain.tsModule.sys, 'readFile');
    const context = fixture.manager.acquire(fixture.project(1));
    for (const [relativePath, text] of Object.entries(files)) {
      const file = fixture.path(...relativePath.split('/'));
      const uri = context.asUri(file);
      const first = context.language.scripts.get(uri);
      expect(first?.snapshot.getText(0, text.length)).toBe(text);
      expect(context.language.scripts.get(uri)?.snapshot).toBe(first?.snapshot);
      expect(countReadCalls(reader.mock.calls, file)).toBe(1);
    }
    expect(
      context.getServiceScripts(fixture.path('src/Entry.astro')),
    ).not.toHaveLength(0);
    const emptyUri = context.asUri(fixture.path('src/empty.ts'));
    expect(context.language.scripts.get(emptyUri)?.snapshot.getLength()).toBe(
      0,
    );
  });

  it('retries missing and throwing reads instead of caching failed input', async () => {
    const fixture = await createScriptReadContext();
    const context = fixture.manager.acquire(fixture.project(1));
    const reader = vi.spyOn(context.toolchain.tsModule.sys, 'readFile');
    const file = fixture.path('src/later.ts');
    const uri = context.asUri(file);
    expect(context.language.scripts.get(uri)).toBeUndefined();
    expect(context.language.scripts.get(uri)).toBeUndefined();
    expect(countReadCalls(reader.mock.calls, file)).toBe(2);
    await writeText(file, 'export const value = 1;');
    const failure = new Error('read failed');
    reader.mockImplementationOnce(() => {
      throw failure;
    });
    expect(() => context.language.scripts.get(uri)).toThrow(failure);
    expect(context.language.scripts.get(uri)?.snapshot.getText(0, 6)).toBe(
      'export',
    );
  });

  it('reads current text after generation replacement and disposal', async () => {
    const fixture = await createScriptReadContext();
    const nextManager = createContextManager();
    const file = fixture.path('src/Entry.astro');
    await writeText(file, '<div>before</div>');
    const first = fixture.manager.acquire(fixture.project(1));
    expect(readSnapshotText(first, file)).toContain('before');
    await writeText(file, '<div>next generation</div>');
    const next = fixture.manager.acquire(fixture.project(2));
    expect(() => first.assertActive()).toThrow('disposed');
    expect(readSnapshotText(next, file)).toContain('next generation');
    fixture.manager.dispose();
    await writeText(file, '<div>next owner</div>');
    const independent = nextManager.acquire(fixture.project(2));
    expect(readSnapshotText(independent, file)).toContain('next owner');
  });
});

describe('Astro semantic toolchain', () => {
  it.each([
    { explicitRoot: false, source: 'a transitive component' },
    { explicitRoot: true, source: 'a component listed as a root' },
  ])('binds compiler requests for $source', async ({ explicitRoot }) => {
    const fixture = await createInstalledToolchainFixture();
    const component = fixture.path('src/Component.astro');
    const support = fixture.path('src/support.d.ts');
    const render = fixture.path('src/render.ts');
    const client = fixture.path('src/client.ts');
    const manager = createContextManager();
    await writeFixtureFiles(fixture.path, {
      'src/Component.astro': [
        '---',
        'import { value } from "./render";',
        'require.resolve("./render");',
        '---',
        '<output>{value}</output>',
        '<script>import "./client";</script>',
      ].join('\n'),
      'src/client.ts': 'export {};',
      'src/render.ts': 'export const value = 1;',
      'src/support.d.ts': 'import "./Component.astro";',
    });
    const context = manager.acquire(
      createAstroSemanticProject({
        analysisGeneration: 0,
        configPath: fixture.path('tsconfig.json'),
        packageRootDir: fixture.rootDir,
        projectFingerprint: 'component-requests',
        readSnapshot: () => ({
          checkerExtensions: ['.astro'],
          compilerOptions: {
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            noLib: true,
            types: [],
          },
          configClosure: [],
          fileNames: [
            support,
            render,
            client,
            ...(explicitRoot ? [component] : []),
          ],
          projectReferences: undefined,
        }),
      }),
    );
    const preparation = prepareAstroSemanticDependencies({
      context,
      filePath: component,
      includeRuntimeOnly: true,
    });
    if (preparation.kind === 'unsupported') throw new Error(preparation.reason);
    const requests = new Map(
      preparation.facts
        .filter((fact) => !fact.runtimeOnly)
        .map(({ importRecord, target }) => [
          importRecord.specifier,
          target?.resolvedFileName,
        ]),
    );
    expect(requests.get('./render')).toBe(render);
    expect(preparation.facts.filter((fact) => fact.runtimeOnly)).toMatchObject([
      {
        importRecord: {
          filePath: component,
          kind: 'require-resolve',
          line: 3,
          specifier: './render',
        },
        provenance: 'strict-source-map',
        target: { resolvedFileName: render },
      },
    ]);
    if (explicitRoot) expect(requests.get('./client')).toBe(client);
    else expect(requests.has('./client')).toBe(false);
  });

  // Real Astro declaration graphs exceeded 30s on Windows CI (up to 93s).
  it('retains package-import Astro facts and scheduling edges through source checking', async () => {
    const fixture = await createInstalledToolchainFixture();
    const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
      configPath: fixture.path('limina.config.mjs'),
      rootDir: fixture.rootDir,
      regions: { checkers: { astro: { include: ['tsconfig.json'] } } },
      source: { knip: false },
    });
    const createProjectConfig = (file: string) =>
      JSON.stringify({
        compilerOptions: {
          allowArbitraryExtensions: true,
          module: 'ESNext',
          moduleResolution: 'Bundler',
          noEmit: true,
          strict: true,
          types: [],
        },
        include: [`src/${file}.astro`],
      });
    await writeFixtureFiles(fixture.path, {
      'package.json': JSON.stringify({
        dependencies: readAstroTestToolchain(requireFromTest).dependencies,
        imports: { '#component': './src/Component.astro' },
        name: 'installed-toolchain-fixture',
        type: 'module',
      }),
      'pnpm-workspace.yaml': 'packages: []\n',
      'src/Component.astro': '<div>Hello</div>\n',
      'src/Entry.astro':
        '---\nimport Component from "#component";\n---\n<Component />\n',
      'tsconfig.component.json': createProjectConfig('Component'),
      'tsconfig.entry.json': createProjectConfig('Entry'),
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          { path: './tsconfig.entry.json' },
          { path: './tsconfig.component.json' },
        ],
      }),
    });

    const preflight = new LiminaPreflightManager({ config });
    disposers.push(() => preflight.dispose());
    const sourceIssues: SourceCheckIssue[] = [];
    await expect(
      isRunSourceCheck(config, {
        deferSnapshot: true,
        preflight,
        report: { defer: true },
        sourceIssues,
      }),
    ).resolves.toBe(true);
    expect(sourceIssues).toEqual([]);
    const caches = preflight.providers.projectDependencies;
    const componentPath = fixture.path('src/Component.astro');
    const fact = caches.projectDependencyPreparationCache
      .values()
      .flatMap(({ facts }) => facts)
      .find(({ semanticSpecifier }) => semanticSpecifier === '#component');
    expect(fact).toMatchObject({
      framework: 'astro',
      importRecord: {
        domain: 'typescript',
        filePath: fixture.path('src/Entry.astro'),
        specifier: '#component',
      },
      provenance: 'strict-source-map',
      target: { resolvedFileName: componentPath },
    });
    expect(fact?.typeEvidence).toBeUndefined();
    const expectedEntries = [
      expect.objectContaining({
        framework: 'astro',
        importRecord: expect.objectContaining({ specifier: '#component' }),
        provenance: 'strict-source-map',
        referenceRequirement: {
          kind: 'source-semantic',
          targetFileName: componentPath,
        },
        resolvedFilePath: componentPath,
        targetKind: 'source',
      }),
    ];
    expect(
      caches.projectDependencyCache
        .values()
        .flatMap(({ dependencies }) => dependencies)
        .toArray(),
    ).toEqual(expect.arrayContaining(expectedEntries));
    const graph = await preflight.ensureGeneratedGraph();
    const expectedDependencyEdges = [
      expect.objectContaining({
        fromConfigPath: fixture.path('tsconfig.entry.json'),
        importedSpecifier: '#component',
        kind: 'framework-schedule',
        resolvedFilePath: componentPath,
        toConfigPath: fixture.path('tsconfig.component.json'),
      }),
    ];
    expect(graph.dependencyEdges).toEqual(
      expect.arrayContaining(expectedDependencyEdges),
    );
  });

  it.each(['astro-v7-min', 'astro'] as const)(
    'loads the real %s owner chain as a supported Astro fixture',
    async (astroInstalledName) => {
      const fixture = await createInstalledToolchainFixture(astroInstalledName);
      const toolchain = resolveAstroSemanticToolchain(fixture.rootDir);
      expect(toolchain.adapter).toEqual({
        family: 'astro-7-check-0.9',
        kind: 'supported',
      });
      expect(toolchain.versions).toMatchObject({
        ...pinnedAdapterVersions,
        astro: readAstroTestToolchain(requireFromTest, astroInstalledName)
          .dependencies.astro,
      });
      expect(toolchain.paths.check.startsWith(fixture.rootDir)).toBe(false);
    },
  );

  it.each(['5.4.5', '5.9.3', '6.0.3'])(
    'accepts Astro 7 with supported TypeScript %s',
    (typeScript) => {
      expect(
        resolveAstroSemanticAdapter({
          ...baseAdapterVersions,
          astro: '7.0.0',
          leafTypeScript: typeScript,
          typeScript,
        }),
      ).toEqual({ family: 'astro-7-check-0.9', kind: 'supported' });
    },
  );

  it('treats Astro 7.0.0 as a floor and checks each split TypeScript version against the declared range', () => {
    const cases: readonly [
      Partial<
        Record<keyof typeof baseAdapterVersions | 'kitTypeScript', string>
      >,
      'supported' | 'unsupported',
    ][] = [
      [{}, 'supported'],
      [{ astro: '6.9.9' }, 'unsupported'],
      [{ astro: '8.0.0' }, 'unsupported'],
      [{ leafTypeScript: '5.9.3' }, 'supported'],
      [{ leafTypeScript: '5.3.3' }, 'unsupported'],
      [{ typeScript: '6.1.0' }, 'unsupported'],
      [{ kitTypeScript: '6.1.0' }, 'unsupported'],
    ];
    for (const [overrides, expectedKind] of cases) {
      expect(
        resolveAstroSemanticAdapter({ ...baseAdapterVersions, ...overrides })
          .kind,
      ).toBe(expectedKind);
    }
  });

  it.each([
    ['0.9.5', 'unsupported'],
    ['0.9.6', 'supported'],
    ['0.9.7', 'supported'],
    ['0.9.8', 'supported'],
    ['0.9.9', 'supported'],
    ['0.9.10', 'supported'],
    ['0.9.11', 'supported'],
    ['0.10.0', 'unsupported'],
    ['0.9.6-beta.1', 'unsupported'],
    ['0.9.7-beta.1', 'supported'],
    ['0.10.0-beta.1', 'supported'],
  ] as const)(
    'uses the check version range and existing prerelease policy for %s',
    (check, kind) => {
      expect(
        resolveAstroSemanticAdapter({
          ...baseAdapterVersions,
          check,
          leafTypeScript: '5.9.3',
          typeScript: '5.9.3',
        }).kind,
      ).toBe(kind);
    },
  );

  it('accepts indirect Astro toolchain versions without pinning them and requires an unambiguous transform backend', () => {
    expect(
      resolveAstroSemanticAdapter({
        ...baseAdapterVersions,
        compiler: '2.13.0',
        languageCore: '2.4.27',
        languageServer: '2.16.12',
        volarKit: '2.4.27',
        volarTypeScript: '2.4.27',
      }),
    ).toEqual({
      family: 'astro-7-check-0.9',
      kind: 'supported',
    });
    expect(resolveAstroSemanticAdapter(astro2TsxBaseAdapterVersions)).toEqual({
      family: 'astro-7-check-0.9-astro2tsx',
      kind: 'supported',
    });
    expect(
      resolveAstroSemanticAdapter({
        ...astro2TsxBaseAdapterVersions,
        astro2tsx: '0.2.0',
        languageCore: '2.5.0',
        languageServer: '2.18.0',
        volarKit: '2.5.0',
        volarTypeScript: '2.5.0',
      }),
    ).toEqual({
      family: 'astro-7-check-0.9-astro2tsx',
      kind: 'supported',
    });
    expect(
      resolveAstroSemanticAdapter({
        ...astro2TsxBaseAdapterVersions,
        compiler: '2.13.1',
      }).kind,
    ).toBe('unsupported');
    expect(
      resolveAstroSemanticAdapter({
        ...astro2TsxBaseAdapterVersions,
        astro2tsx: undefined,
      }).kind,
    ).toBe('unsupported');
  });

  it('resolves @astrojs/language-server 2.17.x with ESM @astrojs/astro2tsx and tracks its cache closure', async () => {
    const fixture = await createToolchainFixture({
      astro2tsxBackend: true,
      selfContainedTypeScript: true,
    });
    const toolchain = resolveAstroSemanticToolchain(fixture.rootDir);
    expect(toolchain.adapter).toEqual({
      family: 'astro-7-check-0.9-astro2tsx',
      kind: 'supported',
    });
    expect(toolchain.versions.astro2tsx).toBe('0.1.6');
    expect(toolchain.versions.compiler).toBeUndefined();
    expect(toolchain.paths.astro2tsx).toContain(
      toPortablePath(path.join('@astrojs', 'astro2tsx', 'package.json')),
    );
    expect(toolchain.paths.compiler).toBeUndefined();

    const tools = readFrameworkTools('astro', fixture.rootDir);
    expect(tools).toBeDefined();
    expect(tools!.isCurrent()).toBe(true);
    const portableFiles = tools!.files.map((file) => toPortablePath(file));
    expect(portableFiles).toEqual(
      expect.arrayContaining([
        expect.stringContaining('astro2tsx.wasm32-wasi.wasm'),
        expect.stringContaining('@astrojs/astro2tsx/index.js'),
        expect.stringContaining('@napi-rs/wasm-runtime/runtime.js'),
        expect.stringContaining('@napi-rs/wasm-runtime/helper.js'),
      ]),
    );
  });

  it('rechecks a same-size Astro transform change after its mtime is restored', async () => {
    const fixture = await createToolchainFixture({
      astro2tsxBackend: true,
      selfContainedTypeScript: true,
    });
    const tools = readFrameworkTools('astro', fixture.rootDir)!;
    const wasm = tools.files.find((file) =>
      file.endsWith('astro2tsx.wasm32-wasi.wasm'),
    )!;
    const date = new Date('2024-04-01T10:22:33Z');
    const observe = (previous?: EpochInputs) => {
      const inputs = new EpochInputs();
      inputs.run(() => observeFrameworkTools(tools, previous));
      return inputs;
    };
    await utimes(wasm, date, date);
    const previous = observe();
    const current = observe(previous);
    expect(current.snapshot()).toEqual(previous.snapshot());
    await writeFile(wasm, 'next-wasm');
    await utimes(wasm, date, date);
    await expect(current.assertStable()).rejects.toThrow(
      AnalysisInputDriftError,
    );
    const fresh = observe();
    expect(fresh.snapshot()).not.toEqual(previous.snapshot());
    expect(observe(previous).snapshot()).toEqual(fresh.snapshot());
  });

  it('fails closed in framework tool fingerprinting when ESM @astrojs/astro2tsx uses dynamic import', async () => {
    const fixture = await createToolchainFixture({
      astro2tsxBackend: true,
      astro2tsxDynamicImport: true,
      selfContainedTypeScript: true,
    });
    expect(resolveAstroSemanticToolchain(fixture.rootDir).adapter.kind).toBe(
      'supported',
    );
    expect(readFrameworkTools('astro', fixture.rootDir)).toBeUndefined();
  });

  it('resolves every package from its declared owner scope and accepts different TypeScript paths', async () => {
    const fixture = await createToolchainFixture();
    const toolchain = resolveAstroSemanticToolchain(fixture.rootDir);
    const volarKitModules = toPortablePath(
      path.join('@volar', 'kit', 'node_modules'),
    );
    expect(toolchain.adapter.kind).toBe('supported');
    expect(toolchain.paths.leafTypeScript).not.toBe(toolchain.paths.typeScript);
    expect(toolchain.versions.leafTypeScript).toBe(
      toolchain.versions.typeScript,
    );
    expect(toolchain.paths.languageServer).toContain(
      toPortablePath(path.join('@astrojs', 'check', 'node_modules')),
    );
    expect(toolchain.paths.volarTypeScript).toContain(volarKitModules);
    expect(toolchain.paths.kitTypeScript).toContain(volarKitModules);
    const kitTypeScriptEntry = toPortablePath(
      path.join(path.dirname(toolchain.paths.kitTypeScript), 'index.cjs'),
    );
    expect(
      toolchain.runtimeModules.map((entry) => ({
        ...entry,
        file: toPortablePath(entry.file),
      })),
    ).toContainEqual({ file: kitTypeScriptEntry, specifier: 'typescript' });
  });

  it('accepts a versionless leaf and package exports that hide internal manifests', async () => {
    const fixture = await createToolchainFixture({ versionlessLeaf: true });
    expect(resolveAstroSemanticToolchain(fixture.rootDir).adapter.kind).toBe(
      'supported',
    );
  });

  it('resolves a self-hosted astro package from its own manifest without node_modules/astro', async () => {
    const fixture = await createToolchainFixture({
      selfContainedTypeScript: true,
      selfHostedAstro: true,
    });
    const toolchain = resolveAstroSemanticToolchain(fixture.rootDir);
    expect(toolchain.adapter.kind).toBe('supported');
    expect(toPortablePath(toolchain.paths.astro)).toBe(
      fixture.path('package.json'),
    );
    expect(toolchain.versions.astro).toBe('7.3.2');
    const tools = readFrameworkTools('astro', fixture.rootDir);
    expect(tools).toBeDefined();
    expect(tools!.isCurrent()).toBe(true);
    expect(tools!.files.map((file) => toPortablePath(file))).toContain(
      fixture.path('package.json'),
    );
  });

  it('tracks workspace-linked astro and language-server packages outside node_modules', async () => {
    const fixture = await createToolchainFixture({
      astro2tsxBackend: true,
      selfContainedTypeScript: true,
    });
    const workspaceAstro = fixture.path('packages/astro');
    const workspaceLanguageServer = fixture.path('packages/language-server');
    const checkDirectory = fixture.path('node_modules/@astrojs/check');
    await mkdir(fixture.path('packages'), { recursive: true });
    await rename(fixture.path('node_modules/astro'), workspaceAstro);
    await symlink(
      workspaceAstro,
      fixture.path('node_modules/astro'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await rename(
      path.join(checkDirectory, 'node_modules/@astrojs/language-server'),
      workspaceLanguageServer,
    );
    await symlink(
      workspaceLanguageServer,
      path.join(checkDirectory, 'node_modules/@astrojs/language-server'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const tools = readFrameworkTools('astro', fixture.rootDir);
    expect(tools).toBeDefined();
    expect(tools!.isCurrent()).toBe(true);
    const portableFiles = tools!.files.map((file) => toPortablePath(file));
    const portableRealpaths = tools!.realpaths.map((file) =>
      toPortablePath(file),
    );
    const expectedAstroManifest = toPortablePath(
      path.join(workspaceAstro, 'package.json'),
    );
    const expectedServerManifest = toPortablePath(
      path.join(workspaceLanguageServer, 'package.json'),
    );
    const expectedServerCore = toPortablePath(
      path.join(workspaceLanguageServer, 'dist/core/index.js'),
    );
    const expectedServerLink = toPortablePath(
      path.join(
        checkDirectory,
        'node_modules/@astrojs/language-server/package.json',
      ),
    );
    expect(portableFiles).toEqual(
      expect.arrayContaining([
        expectedAstroManifest,
        expectedServerManifest,
        expectedServerCore,
      ]),
    );
    expect(portableRealpaths).toEqual(
      expect.arrayContaining([
        fixture.path('node_modules/astro/package.json'),
        expectedServerLink,
      ]),
    );
  });

  it.each<[string, readonly (readonly [ToolchainFixtureOptions, RegExp])[]]>([
    [
      'rejects root fallback and missing internal API shape',
      [
        [{ declareCheck: false }, /workspace-root fallback is not permitted/u],
        [
          { brokenAstroCore: true },
          /approved Astro semantic adapter API shape/u,
        ],
      ],
    ],
    [
      'rejects a missing internal adapter module',
      [[{ missingAstroCore: true }, /Cannot find module/u]],
    ],
    [
      'rejects an incompatible LS-owned compiler API shape',
      [
        [
          { brokenCompilerSync: true },
          /LS-owned @astrojs\/compiler\/sync does not expose/u,
        ],
        [
          { astro2tsxBackend: true, brokenAstro2Tsx: true },
          /LS-owned @astrojs\/astro2tsx does not expose/u,
        ],
        [
          { astro2tsxBackend: true, declareTransform: false },
          /neither @astrojs\/astro2tsx nor @astrojs\/compiler is declared by the owner scope/u,
        ],
        [
          { astro2tsxBackend: true, declareBothTransforms: true },
          /Unsupported Astro semantic toolchain:/u,
        ],
      ],
    ],
    [
      'rejects a root-visible language server that is not declared by check',
      [[{ declareLanguageServer: false }, /not declared by the owner scope/u]],
    ],
  ])('%s', async (_title, checks) => {
    const fixtures = await Promise.all(
      checks.map(([options]) => createToolchainFixture(options)),
    );
    for (const [index, [, pattern]] of checks.entries()) {
      expect(() =>
        resolveAstroSemanticToolchain(fixtures[index]!.rootDir),
      ).toThrow(pattern);
    }
  });

  it('keeps machine paths out of stable toolchain issue identity', async () => {
    const [left, right] = await Promise.all([
      createToolchainFixture({ brokenAstroCore: true }),
      createToolchainFixture({ brokenAstroCore: true }),
    ]);
    const readIdentity = (rootDirectory: string): string => {
      try {
        resolveAstroSemanticToolchain(rootDirectory);
        throw new Error('Expected the toolchain to be rejected.');
      } catch (error) {
        expect(error).toBeInstanceOf(LiminaDependencyError);
        return (error as LiminaDependencyError).issueIdentity;
      }
    };
    expect(readIdentity(left.rootDir)).toBe(readIdentity(right.rootDir));
  });

  it('replays cached Astro preparations, prewarmed runtime facts, and program reads after LRU context eviction', async () => {
    const fixture = await createInstalledToolchainFixture();
    const metrics: string[] = [];
    const manager = new AstroSemanticContextManager({
      maxCachedContexts: 4,
      metrics: {
        record(measurement) {
          metrics.push(measurement.name);
        },
      },
    });
    disposers.push(() => manager.dispose());
    const files: Record<string, string> = {};
    const projectSpecs: {
      component: string;
      project: ReturnType<typeof createAstroSemanticProject>;
      render: string;
    }[] = [];
    for (let index = 0; index < 5; index += 1) {
      const render = fixture.path(`src/p${index}/render.ts`);
      const component = fixture.path(`src/p${index}/Page.astro`);
      files[`src/p${index}/render.ts`] = `export const value = ${index};\n`;
      files[`src/p${index}/Page.astro`] = [
        '---',
        'import { value } from "./render";',
        '---',
        '<output>{value}</output>',
      ].join('\n');
      projectSpecs.push({
        component,
        render,
        project: createAstroSemanticProject({
          analysisGeneration: 0,
          configPath: fixture.path(`tsconfig.p${index}.json`),
          packageRootDir: fixture.rootDir,
          projectFingerprint: `lru-eviction-${index}`,
          readSnapshot: () => ({
            checkerExtensions: ['.astro'],
            compilerOptions: {
              // Only the replayed project needs the cross-toolchain library read.
              ...(index === 0 ? { lib: ['lib.es5.d.ts'] } : { noLib: true }),
              moduleResolution: ts.ModuleResolutionKind.Bundler,
              types: [],
            },
            configClosure: [],
            fileNames: [component, render],
            projectReferences: undefined,
          }),
        }),
      });
    }
    await writeFixtureFiles(fixture.path, files);
    const boundary = createWorkspaceSourceBoundary(
      projectSpecs.flatMap((spec) => [spec.component, spec.render]),
    );
    const first = projectSpecs[0]!;
    const initial = prepareAstroSemanticDependenciesWithManager({
      filePath: first.component,
      manager,
      project: first.project,
      supportInputBoundary: boundary,
    });
    expect(initial.kind).toBe('supported');
    prewarmAstroRuntimeQueries({
      fileNames: [first.component, first.render],
      manager,
      project: first.project,
      supportInputBoundary: boundary,
    });
    for (const spec of projectSpecs.slice(1)) {
      const prepared = prepareAstroSemanticDependenciesWithManager({
        filePath: spec.component,
        manager,
        project: spec.project,
        supportInputBoundary: boundary,
      });
      expect(prepared.kind).toBe('supported');
    }
    expect(manager.hasActiveContext(first.project)).toBe(false);
    const materializationsBeforeReplay = metrics.filter(
      (name) => name === 'astro-context-materialize',
    ).length;
    expect(materializationsBeforeReplay).toBe(5);

    const replayReads = new EpochInputs();
    const replayed = replayReads.collect(() =>
      prepareAstroSemanticDependenciesWithManager({
        filePath: first.component,
        includeRuntimeOnly: true,
        manager,
        project: first.project,
        supportInputBoundary: boundary,
      }),
    );
    expect(replayed.kind).toBe('supported');
    expect(replayReads.hasReads).toBe(true);
    if (replayed.kind === 'supported') {
      expect(
        replayed.facts.some(
          (fact) =>
            fact.importRecord.specifier === './render' &&
            fact.target?.resolvedFileName === first.render,
        ),
      ).toBe(true);
    }

    const programReads = new EpochInputs();
    const isCrossToolchainHit = programReads.collect(() =>
      manager.replayProgramReads(
        first.project,
        [first.render, '/alternate-ts/lib/lib.es5.d.ts'],
        '/alternate-ts/lib',
      ),
    );
    expect(isCrossToolchainHit).toBe(true);
    expect(programReads.hasReads).toBe(true);
    expect(
      manager.replayProgramReads(
        first.project,
        [first.render, fixture.path('src/p0/unloaded.ts')],
        '/alternate-ts/lib',
      ),
    ).toBe(false);
    expect(
      metrics.filter((name) => name === 'astro-context-materialize'),
    ).toHaveLength(materializationsBeforeReplay);
  });

  it('revalidates Astro reads when a producer hands its analysis cache to a new provider', async () => {
    const fixture = await createInstalledToolchainFixture();
    const component = fixture.path('src/Page.astro');
    const render = fixture.path('src/render.ts');
    const outside = fixture.path('shared.ts');
    await writeFixtureFiles(fixture.path, {
      'src/Page.astro': '---\nimport { value } from "./render";\n---\n{value}',
      'src/render.ts': 'export const value = 1;',
      'shared.ts': 'export const shared = 1;',
    });
    const configPath = fixture.path('tsconfig.json');
    const project = (analysisGeneration: number, roots = [component, render]) =>
      createAstroSemanticProject({
        analysisGeneration,
        configPath,
        packageRootDir: fixture.rootDir,
        projectFingerprint: configPath,
        readSnapshot: () => ({
          checkerExtensions: ['.astro'],
          compilerOptions: {
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            noLib: true,
            types: [],
          },
          configClosure: [],
          fileNames: roots,
          projectReferences: undefined,
        }),
      });
    const analysisCache = new NativeAnalysisCache('astro-handoff');
    const manager = () => {
      const instance = new AstroSemanticContextManager({ analysisCache });
      disposers.push(() => instance.dispose());
      return instance;
    };
    const producer = manager();
    const prepared = prepareAstroSemanticDependenciesWithManager({
      filePath: component,
      manager: producer,
      project: project(0),
    });
    expect(prepared.kind).toBe('supported');
    producer.dispose();

    const consumer = manager();
    const next = project(1);
    const inputs = new EpochInputs();
    expect(
      inputs.collect(() => consumer.replayProgramReads(next, [render])),
    ).toBe(true);
    expect(consumer.hasActiveContext(next)).toBe(false);
    expect(consumer.replayProgramReads(next, [render, outside])).toBe(false);
    expect(
      manager().replayProgramReads(project(2, [component, render, outside]), [
        render,
      ]),
    ).toBe(false);
    await inputs.assertStable();
    await writeFile(render, 'export const value = 2;');
    await expect(inputs.assertStable()).rejects.toThrow(
      AnalysisInputDriftError,
    );
    expect(manager().replayProgramReads(project(3), [render])).toBe(false);
  });

  it('persists Astro semantic contexts across snapshots, restores without materializing, invalidates on edits, and fails closed on Svelte components', async () => {
    const fixture = await createInstalledToolchainFixture();
    const configPath = fixture.path('tsconfig.json');
    const component = fixture.path('src/Page.astro');
    const render = fixture.path('src/render.ts');
    const svelteConfigPath = fixture.path('tsconfig.svelte.json');
    const sveltePage = fixture.path('src/WithSvelte.astro');
    const svelteWidget = fixture.path('src/Widget.svelte');
    await writeFixtureFiles(fixture.path, {
      'src/render.ts': 'export const value = 1;\n',
      'src/Page.astro': [
        '---',
        'import { value } from "./render";',
        '---',
        '<output>{value}</output>',
      ].join('\n'),
      'src/Widget.svelte': '<script lang="ts">export let n = 1;</script>{n}\n',
      'src/WithSvelte.astro': [
        '---',
        'import Widget from "./Widget.svelte";',
        '---',
        '<Widget />',
      ].join('\n'),
    });
    const boundary = createWorkspaceSourceBoundary([
      component,
      render,
      sveltePage,
      svelteWidget,
    ]);
    const makeProject = (
      projectConfigPath: string,
      fileNames: string[],
      fingerprint: string,
    ) =>
      createAstroSemanticProject({
        analysisGeneration: 0,
        configPath: projectConfigPath,
        packageRootDir: fixture.rootDir,
        projectFingerprint: fingerprint,
        readSnapshot: () => ({
          checkerExtensions: ['.astro'],
          compilerOptions: {
            lib: ['lib.es5.d.ts'],
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            types: [],
          },
          configClosure: [],
          fileNames,
          projectReferences: undefined,
        }),
      });

    const project = makeProject(
      configPath,
      [component, render],
      'astro-persist-clean',
    );
    const svelteProject = makeProject(
      svelteConfigPath,
      [sveltePage, svelteWidget],
      'astro-persist-svelte',
    );

    const coldCache = new NativeAnalysisCache(
      'astro-persist-test',
      undefined,
      'v1',
    );
    const coldMetrics: string[] = [];
    const coldManager = new AstroSemanticContextManager({
      analysisCache: coldCache,
      metrics: {
        record: (entry) => {
          coldMetrics.push(entry.name);
        },
      },
    });
    disposers.push(() => coldManager.dispose());

    const coldPrepared = prepareAstroSemanticDependenciesWithManager({
      filePath: component,
      manager: coldManager,
      project,
      supportInputBoundary: boundary,
    });
    expect(coldPrepared.kind).toBe('supported');
    prewarmAstroRuntimeQueries({
      fileNames: [component, render],
      manager: coldManager,
      project,
      supportInputBoundary: boundary,
    });
    const coldSvelte = prepareAstroSemanticDependenciesWithManager({
      filePath: sveltePage,
      manager: coldManager,
      project: svelteProject,
      supportInputBoundary: boundary,
    });
    expect(coldSvelte.kind).toBe('supported');
    expect(
      coldMetrics.filter((name) => name === 'astro-context-materialize'),
    ).toHaveLength(2);
    // Match production LiminaPreflightManager.publishAnalysisCache(), which
    // releases and disposes providers before publishing the cache snapshot.
    coldManager.dispose();

    const stored = parseAnalysisSnapshot(
      roundTripAnalysisSnapshot(coldCache.snapshot()),
      'astro-persist-test',
      'v1',
    );
    expect(stored).toBeDefined();
    expect(stored?.astroContexts[configPath]).toBeDefined();
    expect(stored?.astroContexts[svelteConfigPath]).toBeUndefined();

    const warmCache = new NativeAnalysisCache(
      'astro-persist-test',
      stored,
      'v1',
    );
    const warmMetrics: string[] = [];
    const warmManager = new AstroSemanticContextManager({
      analysisCache: warmCache,
      metrics: {
        record: (entry) => {
          warmMetrics.push(entry.name);
        },
      },
    });
    disposers.push(() => warmManager.dispose());

    const warmReads = new EpochInputs();
    const warmPrepared = warmReads.collect(() =>
      prepareAstroSemanticDependenciesWithManager({
        filePath: component,
        includeRuntimeOnly: true,
        manager: warmManager,
        project,
        supportInputBoundary: boundary,
      }),
    );
    expect(warmPrepared.kind).toBe('supported');
    expect(warmReads.hasReads).toBe(true);
    if (warmPrepared.kind === 'supported') {
      expect(
        warmPrepared.facts.some(
          (fact) =>
            fact.importRecord.specifier === './render' &&
            fact.target?.resolvedFileName === render,
        ),
      ).toBe(true);
    }
    expect(warmManager.replayProgramReads(project, [render])).toBe(true);
    expect(
      warmMetrics.filter((name) => name === 'astro-context-materialize'),
    ).toHaveLength(0);
    expect(isUnchangedCache(warmCache)).toBe(true);

    await writeFile(render, 'export const value = 2;\n');
    const editedCache = new NativeAnalysisCache(
      'astro-persist-test',
      stored,
      'v1',
    );
    const editedMetrics: string[] = [];
    const editedManager = new AstroSemanticContextManager({
      analysisCache: editedCache,
      metrics: {
        record: (entry) => {
          editedMetrics.push(entry.name);
        },
      },
    });
    disposers.push(() => editedManager.dispose());

    const editedPrepared = prepareAstroSemanticDependenciesWithManager({
      filePath: component,
      manager: editedManager,
      project,
      supportInputBoundary: boundary,
    });
    expect(editedPrepared.kind).toBe('supported');
    expect(
      editedMetrics.filter((name) => name === 'astro-context-materialize'),
    ).toHaveLength(1);
    expect(isUnchangedCache(editedCache)).toBe(false);
  });

  it.each([false, true])(
    'loads local declaration requests under node_modules and stops at package imports with libReplacement=%s',
    async (libraryReplacement) => {
      const fixture = await createInstalledToolchainFixture();
      const component = fixture.path('src/Page.astro');
      const configPath = fixture.path('tsconfig.json');
      const alias = fixture.path('node_modules/mapped/index.d.ts');
      const relative = fixture.path('node_modules/mapped/relative.d.ts');
      const referenced = fixture.path('node_modules/mapped/referenced.d.ts');
      const external = fixture.path('node_modules/external/index.d.ts');
      await writeFixtureFiles(fixture.path, {
        'src/Page.astro': [
          '---',
          'import "mapped";',
          'import { value } from "local";',
          '---',
          '<p>{value}</p>',
        ].join('\n'),
        'node_modules/mapped/index.d.ts': [
          '/// <reference path="./referenced.d.ts" />',
          'export { value } from "./relative.js";',
        ].join('\n'),
        'node_modules/mapped/relative.d.ts':
          'export { value } from "external";',
        'node_modules/mapped/referenced.d.ts': 'export {};',
        'node_modules/external/index.d.ts':
          'export declare const value: number;',
      });
      const roots = {
        configPath,
        fileNames: [component],
        packageRootDir: fixture.rootDir,
      };
      const context = createContextManager().acquire(
        createAstroSemanticProject({
          analysisGeneration: 0,
          configPath,
          packageRootDir: fixture.rootDir,
          projectFingerprint: 'local-declarations',
          readSnapshot: () => ({
            checkerExtensions: ['.astro'],
            compilerOptions: {
              libReplacement: libraryReplacement,
              moduleResolution: ts.ModuleResolutionKind.Bundler,
              noLib: true,
              paths: { local: [alias] },
              types: [],
            },
            configClosure: [],
            fileNames: roots.fileNames,
            projectReferences: undefined,
          }),
        }),
      );
      const preparation = prepareAstroSemanticDependencies({
        context,
        filePath: component,
        supportInputBoundary: createWorkspaceSourceBoundaryFromProjects([
          roots,
        ]),
      });
      if (preparation.kind === 'unsupported')
        throw new Error(preparation.reason);
      expect(preparation.declarationClosure?.incomplete).toEqual([]);
      expect(preparation.declarationClosure?.links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            target: alias,
            stop: 'external-public-declaration',
          }),
          ...[alias, relative, referenced].map((target) =>
            expect.objectContaining({ target, expansion: true }),
          ),
          expect.objectContaining({
            target: external,
            stop: 'external-public-declaration',
          }),
        ]),
      );
      expect(context.program.getSourceFile(external)).toBeUndefined();
    },
  );

  it('bounds external node_modules declarations while preserving Astro ambient modules, workspace symlink re-entry, and shared default-lib ASTs', async () => {
    const fixture = await createInstalledToolchainFixture();
    const workspacePackageDirectory = fixture.path('packages/shared-pkg');
    const workspaceLink = fixture.path('node_modules/@workspace/shared-pkg');
    const externalDependencyDirectory = fixture.path(
      'node_modules/external-unmanaged',
    );
    await mkdir(workspacePackageDirectory, { recursive: true });
    await mkdir(path.dirname(workspaceLink), { recursive: true });
    await mkdir(externalDependencyDirectory, { recursive: true });
    await writeFixtureFiles(fixture.path, {
      'packages/shared-pkg/package.json': JSON.stringify({
        name: '@workspace/shared-pkg',
        version: '1.0.0',
        types: 'index.d.ts',
      }),
      'packages/shared-pkg/index.d.ts':
        'export declare const sharedWorkspaceValue: number;\n',
      'node_modules/external-unmanaged/package.json': JSON.stringify({
        name: 'external-unmanaged',
        version: '1.0.0',
        types: 'index.d.ts',
      }),
      'node_modules/external-unmanaged/index.d.ts':
        'export declare const unmanagedValue: number;\n',
      'src/p0/Page.astro': [
        '---',
        'import { getImage } from "astro:assets";',
        'import { sharedWorkspaceValue } from "@workspace/shared-pkg";',
        'import { unmanagedValue } from "external-unmanaged";',
        'void getImage; void sharedWorkspaceValue; void unmanagedValue;',
        '---',
        '<p>first</p>',
      ].join('\n'),
      'src/p1/Page.astro': ['---', 'const ok = 1;', '---', '<p>{ok}</p>'].join(
        '\n',
      ),
    });
    await symlink(workspacePackageDirectory, workspaceLink, 'junction');

    const rootManifest = JSON.parse(
      await readFile(fixture.path('package.json'), 'utf8'),
    ) as Record<string, unknown>;
    const manager = new AstroSemanticContextManager({
      governanceRoot: {
        manifest: rootManifest,
        manifestPath: fixture.path('package.json'),
        rootDir: fixture.rootDir,
      },
    });
    disposers.push(() => manager.dispose());
    const makeProject = (index: number) =>
      createAstroSemanticProject({
        analysisGeneration: 0,
        configPath: fixture.path(`tsconfig.p${index}.json`),
        packageRootDir: fixture.rootDir,
        projectFingerprint: `bounded-scope-${index}`,
        readSnapshot: () => ({
          checkerExtensions: ['.astro'],
          compilerOptions: {
            lib: ['lib.es5.d.ts'],
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            types: [],
          },
          configClosure: [],
          fileNames: [fixture.path(`src/p${index}/Page.astro`)],
          projectReferences: undefined,
        }),
      });
    const first = manager.acquire(makeProject(0));
    const second = manager.acquire(makeProject(1));
    const loadedFiles = first.program
      .getSourceFiles()
      .map((sourceFile) => sourceFile.fileName);

    expect(
      loadedFiles.some((file) =>
        file.endsWith('external-unmanaged/index.d.ts'),
      ),
    ).toBe(false);
    expect(loadedFiles.some((file) => file.includes('/astro/dist/'))).toBe(
      false,
    );
    expect(
      loadedFiles.some((file) => file.endsWith('/astro/client.d.ts')),
    ).toBe(true);
    expect(
      loadedFiles.some((file) => file.endsWith('shared-pkg/index.d.ts')),
    ).toBe(true);

    const firstLibrary = first.program
      .getSourceFiles()
      .find((sourceFile) => sourceFile.fileName.endsWith('/lib.es5.d.ts'));
    const secondLibrary = second.program
      .getSourceFiles()
      .find((sourceFile) => sourceFile.fileName.endsWith('/lib.es5.d.ts'));
    expect(firstLibrary).toBeDefined();
    expect(secondLibrary).toBe(firstLibrary);
  });

  it('memoizes Astro toolchain discovery while notifying observers and invalidating leaf manifest edits', async () => {
    const fixture = await createInstalledToolchainFixture();
    const observedScopes: string[] = [];
    const unsubscribe = subscribeToolchainResolved((observation) => {
      observedScopes.push(observation.scopeDir);
    });
    try {
      const first = resolveAstroSemanticToolchain(fixture.rootDir);
      const second = resolveAstroSemanticToolchain(fixture.rootDir);
      expect(second).not.toBe(first);
      expect(second.tsModule).toBe(first.tsModule);
      expect(observedScopes).toEqual([
        toPortablePath(fixture.rootDir),
        toPortablePath(fixture.rootDir),
      ]);

      await writeText(
        fixture.path('package.json'),
        JSON.stringify({ name: 'fixture', private: true }, null, 2),
      );
      expect(() => resolveAstroSemanticToolchain(fixture.rootDir)).toThrow(
        /not declared/u,
      );
    } finally {
      unsubscribe();
    }
  });

  it('flushes dirty Astro context records before closing paged analysis evidence during provider disposal', async () => {
    const fixture = await createInstalledToolchainFixture();
    const configPath = fixture.path('tsconfig.json');
    const component = fixture.path('src/Page.astro');
    const render = fixture.path('src/render.ts');
    await writeFixtureFiles(fixture.path, {
      'src/Page.astro': [
        '---',
        'import { value } from "./render";',
        '---',
        '<p>{value}</p>',
      ].join('\n'),
      'src/render.ts': 'export const value = 1;\n',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          lib: ['lib.es5.d.ts'],
          moduleResolution: 'bundler',
          types: [],
        },
        include: ['src'],
      }),
    });
    const boundary = createWorkspaceSourceBoundary([]);
    const project = createAstroSemanticProject({
      analysisGeneration: 0,
      configPath,
      packageRootDir: fixture.rootDir,
      projectFingerprint: 'astro-dispose-order',
      readSnapshot: () => ({
        checkerExtensions: ['.astro'],
        compilerOptions: {
          lib: ['lib.es5.d.ts'],
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          types: [],
        },
        configClosure: [],
        fileNames: [component, render],
        projectReferences: undefined,
      }),
    });

    const coldCache = new NativeAnalysisCache(
      'astro-dispose-order',
      undefined,
      'v1',
    );
    const coldManager = new AstroSemanticContextManager({
      analysisCache: coldCache,
    });
    expect(
      prepareAstroSemanticDependenciesWithManager({
        filePath: component,
        manager: coldManager,
        project,
        supportInputBoundary: boundary,
      }).kind,
    ).toBe('supported');
    coldManager.dispose();

    const snapshot = coldCache.snapshot();
    const blocks = [...encodeAnalysisBlocks(snapshot)];
    const disk = new Map(
      blocks.map(({ reference, bytes }) => [reference.digest, bytes]),
    );
    const index = {
      header: snapshot.header,
      configModules: snapshot.configModules,
      storage: {
        version: ANALYSIS_STORAGE,
        blocks: blocks.map(({ reference }) => reference),
      },
    };

    vi.stubEnv('LIMINA_WORKFLOW', 'active');
    const scope = new EvidenceScope();
    let isScopeDisposed = false;
    try {
      const opened = scope.run(() =>
        openStoredAnalysisSnapshot(
          index,
          (reference) => disk.get(reference.digest)!,
          'astro-dispose-order',
          'v1',
        ),
      );
      expect(opened).toBeDefined();

      await writeFile(render, 'export const value = 2;\n');
      const warmCache = new NativeAnalysisCache(
        'astro-dispose-order',
        opened,
        'v1',
      );
      const config = {
        configPath: fixture.path('limina.config.ts'),
        rootDir: fixture.rootDir,
      } as ResolvedLiminaConfig;
      const providers = scope.run(() =>
        createAnalysisProviders(config, undefined, undefined, {
          analysisCache: warmCache,
        }),
      );
      expect(
        prepareAstroSemanticDependenciesWithManager({
          filePath: component,
          manager: providers.astroSemanticContexts,
          project,
          supportInputBoundary: boundary,
        }).kind,
      ).toBe('supported');

      // Release the outer EvidenceScope first (matching LiminaPreflightManager.dispose),
      // so AnalysisProviderSet holds the last EvidenceScope owner.
      scope.dispose();
      isScopeDisposed = true;
      expect(() => providers.dispose()).not.toThrow();
      expect(warmCache.snapshot().astroContexts[configPath]).toBeDefined();
    } finally {
      if (!isScopeDisposed) scope.dispose();
      vi.unstubAllEnvs();
    }
  });
});
