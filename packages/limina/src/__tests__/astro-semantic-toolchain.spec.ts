import { createAstroSemanticProject } from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import {
  type AstroTestPackage,
  readAstroTestToolchain,
} from '@limina/gates/test-support/astro-toolchain';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  resolveAstroSemanticAdapter,
  resolveAstroSemanticToolchain,
} from '../checker/astro-semantic-toolchain';
import { isRunSourceCheck } from '../commands/source';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { AstroSemanticContextManager } from '../core/astro-semantic/context';
import { prepareAstroSemanticDependencies } from '../core/astro-semantic/preparation';
import { LiminaDependencyError } from '../dependency-contract';
import { LiminaPreflightManager } from '../preflight/manager';
import type { SourceCheckIssue } from '../source-check/report';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

const requireFromTest = createRequire(import.meta.url);
const liminaPackageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

async function writeText(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

async function linkInstalledPackage(options: {
  installedName: string;
  packageName: string;
  rootDir: string;
}): Promise<void> {
  const segments = options.packageName.split('/');
  const packageBaseName = segments.pop()!;
  const targetDirectory = path.join(
    options.rootDir,
    'node_modules',
    ...segments,
  );
  await mkdir(targetDirectory, { recursive: true });
  await symlink(
    path.join(
      liminaPackageRoot,
      'node_modules',
      ...options.installedName.split('/'),
    ),
    path.join(targetDirectory, packageBaseName),
    'junction',
  );
}

async function createInstalledToolchainFixture(options: {
  astroInstalledName: AstroTestPackage;
}): Promise<{ cleanup: () => Promise<void>; rootDir: string }> {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-installed-astro-toolchain-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  await writeText(
    path.join(rootDirectory, 'package.json'),
    manifest({
      dependencies: readAstroTestToolchain(
        requireFromTest,
        options.astroInstalledName,
      ).dependencies,
      name: 'installed-toolchain-fixture',
      version: '1.0.0',
    }),
  );
  await Promise.all([
    linkInstalledPackage({
      installedName: '@astrojs/check',
      packageName: '@astrojs/check',
      rootDir: rootDirectory,
    }),
    linkInstalledPackage({
      installedName: options.astroInstalledName,
      packageName: 'astro',
      rootDir: rootDirectory,
    }),
    linkInstalledPackage({
      installedName: 'typescript',
      packageName: 'typescript',
      rootDir: rootDirectory,
    }),
  ]);
  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    rootDir: rootDirectory,
  };
}

async function createScriptReadFixture() {
  const fixture = await createInstalledToolchainFixture({
    astroInstalledName: 'astro',
  });
  const file = createFixturePathResolver(fixture.rootDir);
  const project = (analysisGeneration: number) =>
    createAstroSemanticProject({
      analysisGeneration,
      configPath: file('tsconfig.json'),
      packageRootDir: fixture.rootDir,
      projectFingerprint: 'script-reads',
      readSnapshot: () => ({
        checkerExtensions: ['.astro'],
        compilerOptions: { types: [] },
        configClosure: [],
        fileNames: [file('src/Entry.astro')],
        projectReferences: undefined,
      }),
    });
  return { ...fixture, path: file, project };
}

describe('Astro context script reads', () => {
  it('keeps first-read observations eligible for later drift rejection', async () => {
    const fixture = await createScriptReadFixture();
    const manager = new AstroSemanticContextManager();
    try {
      const file = fixture.path('src/Entry.astro');
      await writeText(file, '<div>before</div>');
      const inputs = new EpochInputs();
      const context = inputs.run(() => manager.acquire(fixture.project(1)));
      const uri = context.asUri(file);
      const first = inputs.run(() => context.language.scripts.get(uri));
      const snapshot = first?.snapshot;
      expect(snapshot).toBeDefined();
      await writeText(file, '<div>changed</div>');
      expect(context.language.scripts.get(uri)?.snapshot).toBe(snapshot);
      await expect(inputs.assertStable()).rejects.toThrow(
        AnalysisInputDriftError,
      );
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('reuses successful text including empty scripts while keeping generated Astro scripts', async () => {
    const fixture = await createScriptReadFixture();
    const manager = new AstroSemanticContextManager();
    try {
      const files = {
        'Entry.astro': '---\nconst value = 1;\n---\n<div>{value}</div>',
        'value.ts': 'export const value = 1;',
        'empty.ts': '',
      };
      for (const [name, text] of Object.entries(files))
        await writeText(fixture.path('src', name), text);
      const toolchain = resolveAstroSemanticToolchain(fixture.rootDir);
      const reader = vi.spyOn(toolchain.tsModule.sys, 'readFile');
      const context = manager.acquire(fixture.project(1));
      for (const [name, text] of Object.entries(files)) {
        const file = fixture.path('src', name);
        const uri = context.asUri(file);
        const first = context.language.scripts.get(uri);
        expect(first?.snapshot.getText(0, text.length)).toBe(text);
        expect(context.language.scripts.get(uri)?.snapshot).toBe(
          first?.snapshot,
        );
        expect(
          reader.mock.calls.filter(([name]) => name === file),
        ).toHaveLength(1);
      }
      expect(
        context.getServiceScripts(fixture.path('src/Entry.astro')),
      ).not.toHaveLength(0);
      const emptyUri = context.asUri(fixture.path('src/empty.ts'));
      expect(context.language.scripts.get(emptyUri)?.snapshot.getLength()).toBe(
        0,
      );
    } finally {
      vi.restoreAllMocks();
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('retries missing and throwing reads instead of caching failed input', async () => {
    const fixture = await createScriptReadFixture();
    const manager = new AstroSemanticContextManager();
    try {
      const context = manager.acquire(fixture.project(1));
      const reader = vi.spyOn(context.toolchain.tsModule.sys, 'readFile');
      const file = fixture.path('src/later.ts');
      const uri = context.asUri(file);
      expect(context.language.scripts.get(uri)).toBeUndefined();
      expect(context.language.scripts.get(uri)).toBeUndefined();
      expect(reader.mock.calls.filter(([name]) => name === file)).toHaveLength(
        2,
      );
      await writeText(file, 'export const value = 1;');
      const failure = new Error('read failed');
      reader.mockImplementationOnce(() => {
        throw failure;
      });
      expect(() => context.language.scripts.get(uri)).toThrow(failure);
      const source = context.language.scripts.get(uri);
      expect(source?.snapshot.getText(0, 6)).toBe('export');
    } finally {
      vi.restoreAllMocks();
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('reads current text after generation replacement and disposal', async () => {
    const fixture = await createScriptReadFixture();
    const manager = new AstroSemanticContextManager();
    const nextManager = new AstroSemanticContextManager();
    try {
      const file = fixture.path('src/Entry.astro');
      await writeText(file, '<div>before</div>');
      const first = manager.acquire(fixture.project(1));
      const old = first.language.scripts.get(first.asUri(file))?.snapshot;
      expect(old?.getText(0, old.getLength())).toContain('before');
      await writeText(file, '<div>next generation</div>');
      const next = manager.acquire(fixture.project(2));
      expect(() => first.assertActive()).toThrow('disposed');
      const updated = next.language.scripts.get(next.asUri(file))?.snapshot;
      expect(updated?.getText(0, updated.getLength())).toContain(
        'next generation',
      );
      manager.dispose();
      await writeText(file, '<div>next owner</div>');
      const independent = nextManager.acquire(fixture.project(2));
      const current = independent.language.scripts.get(
        independent.asUri(file),
      )?.snapshot;
      expect(current?.getText(0, current.getLength())).toContain('next owner');
    } finally {
      manager.dispose();
      nextManager.dispose();
      await fixture.cleanup();
    }
  });
});

function manifest(options: {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  exports?: Record<string, string>;
  name: string;
  peerDependencies?: Record<string, string>;
  version?: string;
}): string {
  return `${JSON.stringify({ main: 'index.cjs', ...options })}\n`;
}

async function createToolchainFixture(
  options: {
    brokenCompilerSync?: boolean;
    brokenAstroCore?: boolean;
    declareCheck?: boolean;
    declareLanguageServer?: boolean;
    missingAstroCore?: boolean;
    versionlessLeaf?: boolean;
  } = {},
): Promise<{
  cleanup: () => Promise<void>;
  path: (...segments: string[]) => string;
  rootDir: string;
}> {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-astro-toolchain-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  const fixturePath = createFixturePathResolver(rootDirectory);
  const realTypeScriptEntry = requireFromTest.resolve('typescript');
  const files: Record<string, string> = {
    'package.json': manifest({
      dependencies: {
        astro: '7.3.2',
        ...(options.declareCheck !== false && {
          '@astrojs/check': '0.9.10',
        }),
        ...(options.declareLanguageServer === false && {
          '@astrojs/language-server': '2.16.13',
        }),
        typescript: '6.0.3',
      },
      name: 'fixture',
      version: options.versionlessLeaf ? undefined : '1.0.0',
    }),
    'node_modules/astro/package.json': manifest({
      name: 'astro',
      version: '7.3.2',
    }),
    'node_modules/typescript/index.cjs': `module.exports = require(${JSON.stringify(realTypeScriptEntry)});\n`,
    'node_modules/typescript/package.json': manifest({
      name: 'typescript',
      version: '6.0.3',
    }),
    'node_modules/@astrojs/check/index.cjs': 'module.exports = {};\n',
    'node_modules/@astrojs/check/package.json': manifest({
      dependencies:
        options.declareLanguageServer === false
          ? {}
          : { '@astrojs/language-server': '2.16.13' },
      name: '@astrojs/check',
      peerDependencies: { typescript: '^5.0.0 || ^6.0.0' },
      version: '0.9.10',
    }),
    'node_modules/@astrojs/check/node_modules/typescript/index.cjs': `module.exports = require(${JSON.stringify(realTypeScriptEntry)});\n`,
    'node_modules/@astrojs/check/node_modules/typescript/package.json':
      manifest({ name: 'typescript', version: '6.0.3' }),
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/index.cjs':
      'module.exports = {};\n',
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/package.json':
      manifest({
        dependencies: {
          '@astrojs/compiler': '2.13.1',
          '@volar/kit': '2.4.28',
          '@volar/language-core': '2.4.28',
          'vscode-uri': '3.1.0',
        },
        name: '@astrojs/language-server',
        version: '2.16.13',
      }),
    ...(options.missingAstroCore !== true && {
      'node_modules/@astrojs/check/node_modules/@astrojs/language-server/dist/core/index.js':
        options.brokenAstroCore === true
          ? 'module.exports = { addAstroTypes() {} };\n'
          : 'module.exports = { addAstroTypes() {}, getAstroLanguagePlugin() { return { getLanguageId() {}, createVirtualCode() {}, typescript: { extraFileExtensions: [], getServiceScript() {} } }; } };\n',
    }),
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/dist/core/vue.js':
      'module.exports = { getVueLanguagePlugin() { return { getLanguageId() {}, createVirtualCode() {}, typescript: { extraFileExtensions: [], getServiceScript() {} } }; } };\n',
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/dist/core/svelte.js':
      'module.exports = { getSvelteLanguagePlugin() { return { getLanguageId() {}, createVirtualCode() {}, typescript: { extraFileExtensions: [], getServiceScript() {} } }; } };\n',
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@astrojs/compiler/index.cjs':
      'module.exports = {};\n',
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@astrojs/compiler/sync.cjs':
      options.brokenCompilerSync === true
        ? 'module.exports = {};\n'
        : 'module.exports = { convertToTSX() {} };\n',
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@astrojs/compiler/package.json':
      manifest({
        exports: { '.': './index.cjs', './sync': './sync.cjs' },
        name: '@astrojs/compiler',
        version: '2.13.1',
      }),
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@volar/language-core/index.cjs':
      'module.exports = { createLanguage() {}, forEachEmbeddedCode() {} };\n',
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@volar/language-core/package.json':
      manifest({
        exports: { '.': './index.cjs' },
        name: '@volar/language-core',
        version: '2.4.28',
      }),
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@volar/kit/index.cjs':
      'module.exports = {};\n',
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@volar/kit/package.json':
      manifest({
        dependencies: { '@volar/typescript': '2.4.28' },
        name: '@volar/kit',
        peerDependencies: { typescript: '*' },
        version: '2.4.28',
      }),
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@volar/kit/node_modules/typescript/index.cjs': `module.exports = require(${JSON.stringify(realTypeScriptEntry)});\n`,
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@volar/kit/node_modules/typescript/package.json':
      manifest({ name: 'typescript', version: '6.0.3' }),
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@volar/kit/node_modules/@volar/typescript/index.cjs':
      'module.exports = { createLanguageServiceHost() {} };\n',
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/@volar/kit/node_modules/@volar/typescript/package.json':
      manifest({ name: '@volar/typescript', version: '2.4.28' }),
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/vscode-uri/index.cjs':
      'module.exports = { URI: { file(value) { return { fsPath: value, path: value, toString() { return value; } }; } } };\n',
    'node_modules/@astrojs/check/node_modules/@astrojs/language-server/node_modules/vscode-uri/package.json':
      manifest({ name: 'vscode-uri', version: '3.1.0' }),
  };
  for (const [relativePath, text] of Object.entries(files)) {
    await writeText(fixturePath(...relativePath.split('/')), text);
  }
  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    path: fixturePath,
    rootDir: rootDirectory,
  };
}

describe('Astro semantic toolchain', () => {
  it.each([
    { explicitRoot: false, source: 'a transitive component' },
    { explicitRoot: true, source: 'a component listed as a root' },
  ])('binds compiler requests for $source', async ({ explicitRoot }) => {
    const fixture = await createInstalledToolchainFixture({
      astroInstalledName: 'astro',
    });
    const file = createFixturePathResolver(fixture.rootDir);
    const component = file('src/Component.astro');
    const support = file('src/support.d.ts');
    const render = file('src/render.ts');
    const client = file('src/client.ts');
    const manager = new AstroSemanticContextManager();
    try {
      await Promise.all([
        writeText(
          component,
          [
            '---',
            'import { value } from "./render";',
            '---',
            '<output>{value}</output>',
            '<script>import "./client";</script>',
          ].join('\n'),
        ),
        writeText(support, 'import "./Component.astro";'),
        writeText(render, 'export const value = 1;'),
        writeText(client, 'export {};'),
      ]);
      const context = manager.acquire(
        createAstroSemanticProject({
          analysisGeneration: 0,
          configPath: file('tsconfig.json'),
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
      });
      if (preparation.kind === 'unsupported')
        throw new Error(preparation.reason);
      const requests = new Map(
        preparation.facts.map(({ importRecord, target }) => [
          importRecord.specifier,
          target?.resolvedFileName,
        ]),
      );
      expect(requests.get('./render')).toBe(render);
      if (explicitRoot) expect(requests.get('./client')).toBe(client);
      else expect(requests.has('./client')).toBe(false);
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  // Real Astro declaration graphs exceeded 30s on Windows CI (up to 93s).
  it('retains package-import Astro facts and scheduling edges through source checking', async () => {
    const fixture = await createInstalledToolchainFixture({
      astroInstalledName: 'astro',
    });
    const fixturePath = createFixturePathResolver(fixture.rootDir);
    const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
      configPath: fixturePath('limina.config.mjs'),
      rootDir: fixture.rootDir,
      scope: { checkers: { astro: { include: ['tsconfig.json'] } } },
      source: { knip: false },
    });
    let preflight: LiminaPreflightManager | undefined;
    try {
      await writeText(fixturePath('pnpm-workspace.yaml'), 'packages: []\n');
      await writeText(
        fixturePath('package.json'),
        JSON.stringify({
          name: 'installed-toolchain-fixture',
          type: 'module',
          imports: { '#component': './src/Component.astro' },
          dependencies: readAstroTestToolchain(requireFromTest).dependencies,
        }),
      );
      await writeText(
        fixturePath('src/Entry.astro'),
        '---\nimport Component from "#component";\n---\n<Component />\n',
      );
      await writeText(fixturePath('src/Component.astro'), '<div>Hello</div>\n');
      await writeText(
        fixturePath('tsconfig.json'),
        JSON.stringify({
          files: [],
          references: [
            { path: './tsconfig.entry.json' },
            { path: './tsconfig.component.json' },
          ],
        }),
      );
      for (const [name, file] of [
        ['entry', 'Entry'],
        ['component', 'Component'],
      ]) {
        await writeText(
          fixturePath(`tsconfig.${name}.json`),
          JSON.stringify({
            compilerOptions: {
              module: 'ESNext',
              moduleResolution: 'Bundler',
              strict: true,
              noEmit: true,
              types: [],
              allowArbitraryExtensions: true,
            },
            include: [`src/${file}.astro`],
          }),
        );
      }

      preflight = new LiminaPreflightManager({ config });
      const sourceIssues: SourceCheckIssue[] = [];
      await expect(
        isRunSourceCheck(config, {
          preflight,
          sourceIssues,
          deferSnapshot: true,
          report: { defer: true },
        }),
      ).resolves.toBe(true);
      expect(sourceIssues).toEqual([]);
      const caches = preflight.providers.projectDependencies;
      const fact = caches.projectDependencyPreparationCache
        .values()
        .flatMap(({ facts }) => facts)
        .find(({ semanticSpecifier }) => semanticSpecifier === '#component');
      expect(fact).toMatchObject({
        framework: 'astro',
        provenance: 'strict-source-map',
        importRecord: {
          domain: 'typescript',
          filePath: fixturePath('src/Entry.astro'),
          specifier: '#component',
        },
        target: { resolvedFileName: fixturePath('src/Component.astro') },
      });
      expect(fact?.typeEvidence).toBeUndefined();
      const expectedEntries = [
        expect.objectContaining({
          framework: 'astro',
          provenance: 'strict-source-map',
          importRecord: expect.objectContaining({ specifier: '#component' }),
          resolvedFilePath: fixturePath('src/Component.astro'),
          targetKind: 'source',
          referenceRequirement: {
            kind: 'source-semantic',
            targetFileName: fixturePath('src/Component.astro'),
          },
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
          kind: 'framework-schedule',
          importedSpecifier: '#component',
          fromConfigPath: fixturePath('tsconfig.entry.json'),
          toConfigPath: fixturePath('tsconfig.component.json'),
          resolvedFilePath: fixturePath('src/Component.astro'),
        }),
      ];
      expect(graph.dependencyEdges).toEqual(
        expect.arrayContaining(expectedDependencyEdges),
      );
    } finally {
      preflight?.dispose();
      await fixture.cleanup();
    }
  }, 120_000);

  it.each(['astro-v7-min', 'astro'] as const)(
    'loads the real %s owner chain as a supported Astro fixture',
    async (astroInstalledName) => {
      const fixture = await createInstalledToolchainFixture({
        astroInstalledName,
      });
      try {
        const toolchain = resolveAstroSemanticToolchain(fixture.rootDir);
        expect(toolchain.adapter).toEqual({
          family: 'astro-7-check-0.9',
          kind: 'supported',
        });
        expect(toolchain.versions).toMatchObject({
          astro: readAstroTestToolchain(requireFromTest, astroInstalledName)
            .dependencies.astro,
          check: '0.9.10',
          compiler: '2.13.1',
          languageCore: '2.4.28',
          languageServer: '2.16.13',
          volarKit: '2.4.28',
          volarTypeScript: '2.4.28',
        });
        expect(toolchain.paths.check.startsWith(fixture.rootDir)).toBe(false);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['5.4.5', '5.9.3', '6.0.3'])(
    'accepts Astro 7 with supported TypeScript %s',
    (typeScript) => {
      expect(
        resolveAstroSemanticAdapter({
          astro: '7.0.0',
          check: '0.9.10',
          compiler: '2.13.1',
          languageCore: '2.4.28',
          languageServer: '2.16.13',
          leafTypeScript: typeScript,
          typeScript,
          volarKit: '2.4.28',
          volarTypeScript: '2.4.28',
        }),
      ).toEqual({ family: 'astro-7-check-0.9', kind: 'supported' });
    },
  );

  it('treats Astro 7.0.0 as a floor and checks each split TypeScript version against the declared range', () => {
    const base = {
      astro: '7.3.2',
      check: '0.9.10',
      compiler: '2.13.1',
      languageCore: '2.4.28',
      languageServer: '2.16.13',
      leafTypeScript: '6.0.3',
      typeScript: '6.0.3',
      volarKit: '2.4.28',
      volarTypeScript: '2.4.28',
    };
    expect(resolveAstroSemanticAdapter(base).kind).toBe('supported');
    expect(resolveAstroSemanticAdapter({ ...base, astro: '8.0.0' }).kind).toBe(
      'unsupported',
    );
    expect(
      resolveAstroSemanticAdapter({ ...base, languageServer: '2.16.12' }).kind,
    ).toBe('unsupported');
    expect(
      resolveAstroSemanticAdapter({ ...base, leafTypeScript: '5.9.3' }).kind,
    ).toBe('supported');
    expect(
      resolveAstroSemanticAdapter({ ...base, leafTypeScript: '5.3.3' }).kind,
    ).toBe('unsupported');
    expect(
      resolveAstroSemanticAdapter({ ...base, typeScript: '6.1.0' }).kind,
    ).toBe('unsupported');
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
          astro: '7.3.2',
          check,
          compiler: '2.13.1',
          languageCore: '2.4.28',
          languageServer: '2.16.13',
          leafTypeScript: '5.9.3',
          typeScript: '5.9.3',
          volarKit: '2.4.28',
          volarTypeScript: '2.4.28',
        }).kind,
      ).toBe(kind);
    },
  );

  it.each([
    ['languageServer', '2.16.12'],
    ['compiler', '2.13.0'],
    ['languageCore', '2.4.27'],
    ['volarKit', '2.4.27'],
    ['volarTypeScript', '2.4.27'],
  ] as const)('rejects an unsupported exact %s tuple member', (key, value) => {
    const tuple = {
      astro: '7.3.2',
      check: '0.9.10',
      compiler: '2.13.1',
      languageCore: '2.4.28',
      languageServer: '2.16.13',
      leafTypeScript: '6.0.3',
      typeScript: '6.0.3',
      volarKit: '2.4.28',
      volarTypeScript: '2.4.28',
    };
    expect(resolveAstroSemanticAdapter({ ...tuple, [key]: value }).kind).toBe(
      'unsupported',
    );
  });

  it('resolves every package from its declared owner scope and accepts different TypeScript paths', async () => {
    const fixture = await createToolchainFixture();
    try {
      const toolchain = resolveAstroSemanticToolchain(fixture.rootDir);
      expect(toolchain.adapter.kind).toBe('supported');
      expect(toolchain.paths.leafTypeScript).not.toBe(
        toolchain.paths.typeScript,
      );
      expect(toolchain.versions.leafTypeScript).toBe(
        toolchain.versions.typeScript,
      );
      expect(toolchain.paths.languageServer).toContain(
        toPortablePath(path.join('@astrojs', 'check', 'node_modules')),
      );
      expect(toolchain.paths.volarTypeScript).toContain(
        toPortablePath(path.join('@volar', 'kit', 'node_modules')),
      );
      expect(toolchain.paths.kitTypeScript).toContain(
        toPortablePath(path.join('@volar', 'kit', 'node_modules')),
      );
      const kitTypeScriptEntry = toPortablePath(
        path.join(path.dirname(toolchain.paths.kitTypeScript), 'index.cjs'),
      );
      expect(
        toolchain.runtimeModules.map((entry) => ({
          ...entry,
          file: toPortablePath(entry.file),
        })),
      ).toContainEqual({
        specifier: 'typescript',
        file: kitTypeScriptEntry,
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts a versionless leaf and package exports that hide internal manifests', async () => {
    const fixture = await createToolchainFixture({ versionlessLeaf: true });
    try {
      expect(resolveAstroSemanticToolchain(fixture.rootDir).adapter.kind).toBe(
        'supported',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects root fallback and missing internal API shape', async () => {
    const rootFallback = await createToolchainFixture({ declareCheck: false });
    const brokenShape = await createToolchainFixture({
      brokenAstroCore: true,
    });
    try {
      expect(() => resolveAstroSemanticToolchain(rootFallback.rootDir)).toThrow(
        /workspace-root fallback is not permitted/u,
      );
      expect(() => resolveAstroSemanticToolchain(brokenShape.rootDir)).toThrow(
        /approved Astro semantic adapter API shape/u,
      );
    } finally {
      await Promise.all([rootFallback.cleanup(), brokenShape.cleanup()]);
    }
  });

  it('rejects a missing internal adapter module', async () => {
    const fixture = await createToolchainFixture({ missingAstroCore: true });
    try {
      expect(() => resolveAstroSemanticToolchain(fixture.rootDir)).toThrow(
        /Cannot find module/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects an incompatible LS-owned compiler API shape', async () => {
    const fixture = await createToolchainFixture({
      brokenCompilerSync: true,
    });
    try {
      expect(() => resolveAstroSemanticToolchain(fixture.rootDir)).toThrow(
        /LS-owned @astrojs\/compiler\/sync does not expose/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a root-visible language server that is not declared by check', async () => {
    const fixture = await createToolchainFixture({
      declareLanguageServer: false,
    });
    try {
      expect(() => resolveAstroSemanticToolchain(fixture.rootDir)).toThrow(
        /not declared by the owner scope/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps machine paths out of stable toolchain issue identity', async () => {
    const left = await createToolchainFixture({ brokenAstroCore: true });
    const right = await createToolchainFixture({ brokenAstroCore: true });
    try {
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
    } finally {
      await Promise.all([left.cleanup(), right.cleanup()]);
    }
  });
});
