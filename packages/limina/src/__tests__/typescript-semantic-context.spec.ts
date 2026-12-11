import { normalizeAbsolutePath } from '#utils/path';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBoundedTypeScriptSemanticContext,
  createWorkspaceSourceBoundary,
} from '../core/typescript-semantic';
import type { TypeScriptSemanticContext } from '../core/typescript-semantic/contracts';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createFixturePathResolver } from './helpers/path';

type FixtureFiles = Record<string, string | Record<string, unknown>>;

const BUNDLER_OPTIONS: ts.CompilerOptions = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
};

const NODE_NEXT_OPTIONS: ts.CompilerOptions = {
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
};

const temporaryRoots: string[] = [];
const activeContexts: TypeScriptSemanticContext[] = [];

function packageManifest(
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { name, version: '1.0.0', ...extra };
}

function externalPackageFiles(): FixtureFiles {
  return {
    'node_modules/pkg/index.d.ts': "export * from './internal';\n",
    'node_modules/pkg/internal.d.ts': 'export declare const internal: true;\n',
    'node_modules/pkg/package.json': packageManifest('pkg', {
      types: './index.d.ts',
    }),
  };
}

async function createFixture(files: FixtureFiles) {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-ts-semantic-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  temporaryRoots.push(rootDirectory);
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = path.join(rootDirectory, relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(
      filePath,
      typeof content === 'string' ? content : JSON.stringify(content),
      'utf8',
    );
  }
  const file = createFixturePathResolver(rootDirectory);
  const native = (...segments: string[]) =>
    path.join(rootDirectory, ...segments);
  const indexFile = native('src/index.ts');
  const context = (
    options: {
      unavailableCoverage?: boolean;
      coverageConfigs?: string[];
      fileNames?: string[];
      options?: ts.CompilerOptions;
      projectReferences?: readonly ts.ProjectReference[];
      rootDirectory?: string;
      workspaceSourceFileNames?: string[];
    } = {},
  ): TypeScriptSemanticContext => {
    const baseDirectory = options.rootDirectory ?? rootDirectory;
    const configPath = path.join(baseDirectory, 'tsconfig.json');
    const fileNames = options.fileNames ?? [indexFile];
    const coverageConfigs = options.coverageConfigs ?? [configPath];
    const coverage = options.unavailableCoverage
      ? undefined
      : readFixtureSourceCoverage(coverageConfigs.map(normalizeAbsolutePath));
    const created = createBoundedTypeScriptSemanticContext({
      admissionMode: 'coverage-bounded',
      configPath,
      fileNames,
      options: {
        ...BUNDLER_OPTIONS,
        configFilePath: configPath,
        ...options.options,
      },
      projectReferences: options.projectReferences,
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        options.workspaceSourceFileNames ?? fileNames,
        undefined,
        coverage,
      ),
    });
    activeContexts.push(created);
    return created;
  };
  return { rootDirectory, file, native, indexFile, context };
}

function resolveRecord(
  context: TypeScriptSemanticContext,
  fileName: string,
  kind = 'static',
) {
  const record = context
    .getImportRecords(fileName)
    .find((entry) => entry.kind === kind)!;
  return context.resolveImportRecord(record);
}

function expectUnloaded(
  context: TypeScriptSemanticContext,
  ...fileNames: string[]
) {
  for (const fileName of fileNames)
    expect(context.program.getSourceFile(fileName)).toBeUndefined();
}

function parseConfig(configPath: string): ts.ParsedCommandLine {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      fileExists: ts.sys.fileExists,
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(String(diagnostic.messageText));
      },
      readDirectory: ts.sys.readDirectory,
      readFile: ts.sys.readFile,
      useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    },
  );
  if (parsed === undefined) throw new Error(`Unable to parse ${configPath}.`);
  return parsed;
}

afterEach(async () => {
  for (const context of activeContexts.splice(0)) context.dispose();
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((rootDirectory) =>
        rm(rootDirectory, { force: true, recursive: true }),
      ),
  );
});

describe('bounded TypeScript semantic context', () => {
  it('preserves an explicit JSON project root admitted by checker extension authority', async () => {
    const fixture = await createFixture({
      'src/data.json': '{"value":true}\n',
      'tsconfig.json': '{}\n',
    });
    const jsonFile = fixture.file('src/data.json');
    const context = fixture.context({
      fileNames: [jsonFile],
      options: { resolveJsonModule: true },
    });

    expect(context.program.getRootFileNames()).toContain(jsonFile);
    expect(context.program.getSourceFile(jsonFile)).toBeDefined();
  });

  it.each<{
    title: string;
    files: FixtureFiles;
    targetPath: string;
    options?: ts.CompilerOptions;
  }>([
    {
      title: 'does not incidentally admit a resolved non-root JSON module',
      files: {
        'src/data.json': '{"value":true}\n',
        'src/index.ts': "import data from './data.json';\nvoid data;\n",
        'tsconfig.json': '{}\n',
      },
      targetPath: 'src/data.json',
      options: {
        allowSyntheticDefaultImports: true,
        resolveJsonModule: true,
      },
    },
    {
      title:
        'blocks ordinary transitive source while retaining its physical ledger target',
      files: {
        'src/index.ts': "import './internal';\n",
        'src/internal.ts': 'export const internal = true;\n',
        'tsconfig.json': '{}\n',
      },
      targetPath: 'src/internal.ts',
    },
  ])('$title', async ({ files, targetPath, options }) => {
    const fixture = await createFixture(files);
    const targetFile = fixture.file(targetPath);
    const context = fixture.context({ options });

    expect(
      resolveRecord(context, fixture.indexFile).target?.resolvedFileName,
    ).toBe(targetFile);
    expectUnloaded(context, targetFile);
  });

  it('stops external declarations despite complete Coverage and retains their incoming target', async () => {
    const fixture = await createFixture({
      ...externalPackageFiles(),
      'src/index.ts': "import { internal } from 'pkg';\nvoid internal;\n",
      'tsconfig.json': '{}\n',
      'tsconfig.coverage.json': {
        files: [
          'node_modules/pkg/index.d.ts',
          'node_modules/pkg/internal.d.ts',
        ],
      },
    });
    const context = fixture.context({
      coverageConfigs: [
        fixture.native('tsconfig.json'),
        fixture.native('tsconfig.coverage.json'),
      ],
    });

    expectUnloaded(context, fixture.file('node_modules/pkg/internal.d.ts'));
    expect(
      resolveRecord(context, fixture.indexFile).target?.resolvedFileName,
    ).toBe(fixture.file('node_modules/pkg/index.d.ts'));
  });

  it('retains root dependency facts while an unavailable Coverage index stops the closure', async () => {
    const fixture = await createFixture({
      ...externalPackageFiles(),
      'src/env.d.ts': 'declare const fromPath: true;\n',
      'src/index.ts': [
        '/// <reference path="./env.d.ts" />',
        "import { internal } from 'pkg';",
        'void internal;',
        '',
      ].join('\n'),
      'tsconfig.json': '{}\n',
    });
    const packageEntry = fixture.file('node_modules/pkg/index.d.ts');
    const packageInternal = fixture.file('node_modules/pkg/internal.d.ts');
    const referencedFile = fixture.file('src/env.d.ts');
    const context = fixture.context({ unavailableCoverage: true });

    expect(
      resolveRecord(context, fixture.indexFile).target?.resolvedFileName,
    ).toBe(packageEntry);
    expect(
      resolveRecord(context, fixture.indexFile, 'triple-slash-path').target
        ?.resolvedFileName,
    ).toBe(referencedFile);
    expect(context.program.getSourceFile(fixture.indexFile)).toBeDefined();
    expectUnloaded(context, packageEntry, packageInternal, referencedFile);
    expect(
      context.program
        .getSourceFiles()
        .some((entry) => path.basename(entry.fileName).startsWith('lib.')),
    ).toBe(false);
  });

  it.each([false, true])(
    'loads declarations by actual target membership across preserveSymlinks=%s',
    async (preserveSymlinks) => {
      const fixture = await createFixture({
        'external/pkg/index.d.ts': 'export declare const value: true;\n',
        'external/pkg/package.json': packageManifest('pkg', {
          types: './index.d.ts',
        }),
        'node_modules/.keep': '',
        'src/index.ts': "import { value } from 'pkg';\nvoid value;\n",
        'tsconfig.json': '{}\n',
      });
      await symlink(
        fixture.native('external/pkg'),
        fixture.native('node_modules/pkg'),
        'dir',
      );
      const context = fixture.context({
        options: { ...NODE_NEXT_OPTIONS, preserveSymlinks },
      });

      const target = resolveRecord(context, fixture.indexFile).target;
      const realTarget = fixture.file('external/pkg/index.d.ts');
      const aliasTarget = fixture.file('node_modules/pkg/index.d.ts');
      const inputs = parseConfig(fixture.native('tsconfig.json')).fileNames;
      expect(inputs).toContain(realTarget);
      expect(inputs).not.toContain(aliasTarget);
      expect(target?.resolvedFileName).toBe(
        preserveSymlinks ? aliasTarget : realTarget,
      );
      expect(target?.isExternalLibraryImport).toBe(true);
      expect(
        context.nativeEvidence?.coverage.find(
          (coverage) =>
            coverage.target.lexicalPath === target!.resolvedFileName,
        ),
      ).toMatchObject({
        completeness: 'complete',
        state: preserveSymlinks ? 'uncovered' : 'unique',
      });
      expect(
        context.program.getSourceFile(target!.resolvedFileName) !== undefined,
      ).toBe(preserveSymlinks);
    },
  );

  it.each([false, true])(
    'blocks a governed workspace source reached through node_modules with preserveSymlinks=%s',
    async (preserveSymlinks) => {
      const fixture = await createFixture({
        'A/node_modules/@workspace/.keep': '',
        'A/src/index.ts': [
          "import { value } from '@workspace/b';",
          'void value;',
          'void foreignGlobal;',
          '',
        ].join('\n'),
        'A/tsconfig.json': '{}\n',
        'B/package.json': packageManifest('@workspace/b', {
          exports: { '.': './src/index.ts' },
          type: 'module',
        }),
        'B/src/env.d.ts': 'declare const foreignGlobal: true;\n',
        'B/src/index.ts': [
          '/// <reference path="./env.d.ts" />',
          'export const value = foreignGlobal;',
          '',
        ].join('\n'),
        'B/tsconfig.json': '{}\n',
      });
      await symlink(
        fixture.native('B'),
        fixture.native('A/node_modules/@workspace/b'),
        'dir',
      );
      const sourceFile = fixture.native('A/src/index.ts');
      const foreignSource = fixture.file('B/src/index.ts');
      const foreignEnvironment = fixture.file('B/src/env.d.ts');
      const context = fixture.context({
        fileNames: [sourceFile],
        options: { ...NODE_NEXT_OPTIONS, preserveSymlinks },
        rootDirectory: fixture.native('A'),
        workspaceSourceFileNames: [
          sourceFile,
          foreignSource,
          foreignEnvironment,
        ],
      });

      const target = resolveRecord(context, sourceFile).target;
      expect(target?.isExternalLibraryImport).toBe(true);
      expectUnloaded(
        context,
        target!.resolvedFileName,
        foreignSource,
        foreignEnvironment,
      );
      expect(
        context.program
          .getSemanticDiagnostics()
          .some(
            (diagnostic) =>
              diagnostic.code === 2304 &&
              String(diagnostic.messageText).includes('foreignGlobal'),
          ),
      ).toBe(true);
    },
  );

  it('preserves raw project references and retains declaration outputs without loading implementation', async () => {
    const fixture = await createFixture({
      'A/src/index.ts': [
        "import { value } from '../../B/src/index';",
        'void value;',
        '',
      ].join('\n'),
      'A/tsconfig.json': {
        compilerOptions: {
          module: 'esnext',
          moduleResolution: 'bundler',
        },
        files: ['src/index.ts'],
        references: [{ path: '../B' }],
      },
      'B/src/index.d.ts': 'export declare const value = true;\n',
      'B/src/index.ts': 'export const value = true;\n',
      'B/tsconfig.json': {
        compilerOptions: { composite: true },
        include: ['src/index.ts'],
      },
    });
    const sourceFile = fixture.native('A/src/index.ts');
    const referencedFile = fixture.file('B/src/index.ts');
    const referencedDeclaration = fixture.file('B/src/index.d.ts');
    const parsed = parseConfig(fixture.native('A/tsconfig.json'));
    const withoutReference = fixture.context({
      fileNames: [sourceFile],
      rootDirectory: fixture.native('A'),
    });
    const withReference = fixture.context({
      fileNames: [sourceFile],
      projectReferences: parsed.projectReferences,
      rootDirectory: fixture.native('A'),
    });

    expectUnloaded(withoutReference, referencedFile);
    const redirectedSourceFile =
      withReference.program.getSourceFile(referencedFile);
    expect(redirectedSourceFile?.fileName).toBe(referencedDeclaration);
    expect(withReference.program.getSourceFile(referencedDeclaration)).toBe(
      redirectedSourceFile,
    );
    expect(
      withReference.program.getResolvedProjectReferences()?.[0],
    ).toBeDefined();
  });

  it('keeps NodeNext resolution occurrence- and mode-aware', async () => {
    const fixture = await createFixture({
      'node_modules/dual/import.d.mts':
        'declare const value: "import"; export default value;\n',
      'node_modules/dual/import.js': 'export default "import";\n',
      'node_modules/dual/package.json': packageManifest('dual', {
        exports: {
          '.': {
            import: { default: './import.js', types: './import.d.mts' },
            require: { default: './require.cjs', types: './require.d.cts' },
          },
        },
        type: 'module',
      }),
      'node_modules/dual/require.cjs': 'module.exports = "require";\n',
      'node_modules/dual/require.d.cts':
        'declare const value: "require"; export = value;\n',
      'src/index.mts': [
        "import imported from 'dual';",
        "import required = require('dual');",
        'void imported;',
        'void required;',
        '',
      ].join('\n'),
      'tsconfig.json': '{}\n',
    });
    const sourceFile = fixture.native('src/index.mts');
    const context = fixture.context({
      fileNames: [sourceFile],
      options: { ...NODE_NEXT_OPTIONS, target: ts.ScriptTarget.ES2023 },
    });

    const records = context
      .getImportRecords(sourceFile)
      .filter((record) => record.specifier === 'dual');
    const staticResolution = context.resolveImportRecord(records[0]!);
    const equalsResolution = context.resolveImportRecord(records[1]!);

    expect(records.map((record) => record.kind)).toEqual([
      'static',
      'import-equals',
    ]);
    expect(staticResolution.target?.resolvedFileName).toBe(
      fixture.file('node_modules/dual/import.d.mts'),
    );
    expect(equalsResolution.target?.resolvedFileName).toBe(
      fixture.file('node_modules/dual/require.d.cts'),
    );
    expect(staticResolution.resolutionMode).not.toBe(
      equalsResolution.resolutionMode,
    );
    expect(staticResolution.identity).not.toBe(equalsResolution.identity);
  });

  it('uses path, type-reference, and configured-types channels without module reinterpretation', async () => {
    const fixture = await createFixture({
      'node_modules/happy-dom/index.d.ts':
        'export declare const environment: true;\n',
      'node_modules/happy-dom/package.json': packageManifest('happy-dom', {
        types: './index.d.ts',
      }),
      'src/env.d.ts': 'declare const fromPath: true;\n',
      'src/index.ts': [
        ['// @vitest', '-environment happy-dom'].join(''),
        '/// <reference path="./env.d.ts" />',
        '/// <reference types="foo" />',
        'export {};',
        '',
      ].join('\n'),
      'tsconfig.json': '{}\n',
      'types/configured/index.d.ts': 'declare const configured: true;\n',
      'types/foo/index.d.ts': 'declare const foo: true;\n',
    });
    const context = fixture.context({
      options: {
        typeRoots: [fixture.native('types')],
        types: ['configured'],
      },
    });

    const pathResolution = resolveRecord(
      context,
      fixture.indexFile,
      'triple-slash-path',
    );
    const typesResolution = resolveRecord(
      context,
      fixture.indexFile,
      'triple-slash-types',
    );

    expect(
      context
        .getImportRecords(fixture.indexFile)
        .some((record) => record.specifier === 'happy-dom'),
    ).toBe(false);
    expect(pathResolution.channel).toBe('triple-slash-path');
    expect(pathResolution.target?.resolvedFileName).toBe(
      fixture.file('src/env.d.ts'),
    );
    expect(typesResolution.channel).toBe('triple-slash-types');
    expect(typesResolution.target?.resolvedFileName).toBe(
      fixture.file('types/foo/index.d.ts'),
    );
    expectUnloaded(
      context,
      pathResolution.target!.resolvedFileName,
      typesResolution.target!.resolvedFileName,
      fixture.native('types/configured/index.d.ts'),
    );
    expect(
      context.nativeEvidence?.requests.filter(
        (request) => request.channel === 'module',
      ),
    ).toEqual([]);
    expect(
      context.nativeEvidence?.requests
        .filter((request) => request.channel === 'type-directive')
        .map((request) => request.specifier),
    ).toEqual(expect.arrayContaining(['configured', 'foo']));
  });

  it('resolves jsxImportSource through the synthetic JSX runtime occurrence', async () => {
    const fixture = await createFixture({
      'node_modules/custom/jsx-runtime.d.ts': [
        'export namespace JSX {',
        '  interface IntrinsicElements { div: {}; }',
        '}',
        'export declare function jsx(): unknown;',
        '',
      ].join('\n'),
      'node_modules/custom/package.json': packageManifest('custom', {
        exports: { './jsx-runtime': './jsx-runtime.d.ts' },
      }),
      'src/index.tsx': [
        '/** @jsxImportSource custom */',
        'export const value = <div />;',
        '',
      ].join('\n'),
      'tsconfig.json': '{}\n',
    });
    const sourceFile = fixture.native('src/index.tsx');
    const context = fixture.context({
      fileNames: [sourceFile],
      options: { jsx: ts.JsxEmit.ReactJSX },
    });

    const resolution = resolveRecord(context, sourceFile, 'jsx-import-source');
    expect(resolution.channel).toBe('jsx-runtime');
    expect(resolution.target?.resolvedFileName).toBe(
      fixture.file('node_modules/custom/jsx-runtime.d.ts'),
    );
  });

  it('retains a compiler-requested unmanaged TypeScript library replacement', async () => {
    const fixture = await createFixture({
      'node_modules/@typescript/lib-dom/index.d.ts':
        'interface CustomDocument { replacement: true; }\n',
      'node_modules/@typescript/lib-dom/package.json': packageManifest(
        '@typescript/lib-dom',
        { types: './index.d.ts' },
      ),
      'src/index.ts': 'export {};\n',
      'tsconfig.json': '{}\n',
    });
    const replacement = fixture.file(
      'node_modules/@typescript/lib-dom/index.d.ts',
    );
    const context = fixture.context({
      options: { lib: ['lib.dom.d.ts'], libReplacement: true },
    });

    expect(context.program.getSourceFile(replacement)?.fileName).toBe(
      replacement,
    );
    expect(context.nativeEvidence?.resolutions).toContainEqual(
      expect.objectContaining({
        target: expect.objectContaining({ lexicalPath: replacement }),
      }),
    );
  });
});
