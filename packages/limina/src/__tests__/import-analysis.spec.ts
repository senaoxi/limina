import { resolveModuleNameWithOxc } from '#core/import-analysis/runner';
import {
  collectImportsFromFile,
  createImportAnalysisContext,
  resolveInternalImport,
} from '#core/import-graph/context';
import { rm } from 'node:fs/promises';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { collectCommentImports } from '../core/import-analysis/comment-imports';
import { createLineStartsGetter } from '../core/import-analysis/records';
import { collectRequireImportsFromSourceFile } from '../core/import-analysis/require-bindings';
import {
  collectTypeScriptImports,
  collectTypeScriptSourceFileImports,
  collectTypeScriptSourceTextImports,
} from '../core/import-analysis/typescript-imports';
import {
  createFixtureWriter,
  createTemporaryDirectory,
} from './helpers/fixture-files';
import { createTestMetricsRecorder } from './helpers/metrics';
import { toPortablePath } from './helpers/path';

type CollectedRecord = ReturnType<
  typeof collectTypeScriptSourceTextImports
>[number];

const emptyTsconfig = tsconfig();
const frameworkContextError =
  'Framework source requires project/checker context; use getResolvedImports(file, project).';

function tsconfig(compilerOptions: Record<string, unknown> = {}): string {
  return JSON.stringify({ compilerOptions });
}

function targetPathsTsconfig(target: string): string {
  return tsconfig({ baseUrl: '.', paths: { '@target': [target] } });
}

async function withFixtureFiles<Files extends Record<string, string | Buffer>>(
  files: Files,
  callback: (fixture: {
    files: { [Key in keyof Files]: string };
    rootDirectory: string;
    write: (filePath: string, content: string | Buffer) => Promise<string>;
  }) => Promise<void>,
): Promise<void> {
  const rootDirectory = await createTemporaryDirectory(
    'limina-import-analysis-',
  );
  const write = createFixtureWriter(rootDirectory);
  try {
    const writtenFiles: Record<string, string> = {};
    for (const [relativePath, content] of Object.entries(files)) {
      writtenFiles[relativePath] = await write(relativePath, content);
    }
    await callback({
      files: writtenFiles as { [Key in keyof Files]: string },
      rootDirectory,
      write,
    });
  } finally {
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

function summarizeKindAndSpecifier(records: readonly CollectedRecord[]) {
  return records.map(({ kind, specifier }) => ({ kind, specifier }));
}

function summarizeWithLine(records: readonly CollectedRecord[]) {
  return records.map(({ kind, line, specifier }) => ({
    kind,
    line,
    specifier,
  }));
}

function summarizeTuples(records: readonly CollectedRecord[]) {
  return records.map(({ kind, specifier }) => [kind, specifier]);
}

function filterCommonJsRecords(records: readonly CollectedRecord[]) {
  return records.filter((record) =>
    ['commonjs', 'require-resolve'].includes(record.kind),
  );
}

function tokenSlice(sourceText: string, record: CollectedRecord): string {
  return sourceText.slice(record.locator.sourceStart, record.locator.sourceEnd);
}

function expectResolvedPath(
  actual: string | null | undefined,
  expected: string,
): void {
  expect(toPortablePath(actual ?? '')).toBe(toPortablePath(expected));
}

function collectRequireImportsWithWalkSpy(
  filePath: string,
  sourceText: string,
) {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const forEachChild = vi.fn(ts.forEachChild);
  const records = collectRequireImportsFromSourceFile({
    filePath: sourceFile.fileName,
    sourceFile,
    sourceText,
    scriptKind: ts.ScriptKind.TS,
    tsModule: { ...ts, forEachChild } as typeof ts,
  });
  return { forEachChild, records, sourceFile };
}

function metricCount(
  metrics: ReturnType<typeof createTestMetricsRecorder>,
  name: string,
  kind?: string,
): number {
  return (
    metrics
      .snapshot()
      .find(
        (metric) =>
          metric.name === name && (kind === undefined || metric.kind === kind),
      )?.count ?? 0
  );
}

describe('import analysis', () => {
  it.each([
    {
      filePath: 'data.json',
      scriptKind: ts.ScriptKind.Unknown,
      hasDirective: false,
    },
    { filePath: 'data.json', scriptKind: ts.ScriptKind.TS, hasDirective: true },
    {
      filePath: 'data.ts',
      scriptKind: ts.ScriptKind.JSON,
      hasDirective: false,
    },
  ])(
    'uses script kind $scriptKind for comment imports in $filePath',
    ({ filePath, scriptKind, hasDirective }) => {
      const sourceText = '/// <reference path="./shape.d.ts" />\n{}\n';
      const sourceFile = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        scriptKind,
      );
      const expected = hasDirective
        ? [{ kind: 'triple-slash-path', specifier: './shape.d.ts' }]
        : [];
      const fromText = collectTypeScriptSourceTextImports({
        filePath,
        sourceText,
        scriptKind,
      });
      const fromFile = collectTypeScriptSourceFileImports({
        filePath,
        sourceFile,
      });
      expect(summarizeKindAndSpecifier(fromText)).toEqual(expected);
      expect(summarizeKindAndSpecifier(fromFile)).toEqual(expected);
    },
  );

  it('reads standalone UTF-16 sources using compiler positions and module names', () =>
    withFixtureFiles(
      {
        'input.ts': Buffer.from('\u{FEFF}import "./觿";', 'utf16le').swap16(),
      },
      async ({ files, rootDirectory }) => {
        expect(
          collectImportsFromFile(files['input.ts'], rootDirectory),
        ).toMatchObject([
          { specifier: './觿', locator: { sourceStart: 7, sourceEnd: 12 } },
        ]);
      },
    ));

  it('does not prepare CommonJS scopes for a declaration tree without candidate calls', () => {
    const sourceText = Array.from(
      { length: 128 },
      (_, index) => `export declare const value${index}: string;`,
    ).join('\n');
    const { forEachChild, records } = collectRequireImportsWithWalkSpy(
      '/virtual/types.d.ts',
      sourceText,
    );
    expect(records).toEqual([]);
    expect(forEachChild.mock.calls.length).toBeLessThan(128 * 10);
  });

  it.each(['ts', 'vue', 'astro', 'svelte'])(
    'reads the supplied mutable %s AST instead of memoizing its original text',
    (suffix) => {
      const filePath = `/virtual/foreign.${suffix}`;
      const sourceFile = ts.createSourceFile(
        filePath,
        "import 'first';",
        ts.ScriptTarget.Latest,
        true,
      );
      const input = { sourceFile, filePath, tsModule: ts };
      expect(collectTypeScriptSourceFileImports(input)[0]?.specifier).toBe(
        'first',
      );
      const literal = (sourceFile.statements[0] as ts.ImportDeclaration)
        .moduleSpecifier as ts.StringLiteral & { text: string };
      literal.text = 'changed';
      expect(collectTypeScriptSourceFileImports(input)[0]?.specifier).toBe(
        'changed',
      );
    },
  );

  it('uses the injected TypeScript module for AST, scanner, and CommonJS enumeration', () => {
    const isImportDeclaration = vi.fn(ts.isImportDeclaration);
    const createScanner = vi.fn(ts.createScanner);
    const forEachChild = vi.fn(ts.forEachChild);
    const tsModule = {
      ...ts,
      createScanner,
      forEachChild,
      isImportDeclaration,
    } as unknown as typeof ts;
    const sourceFile = tsModule.createSourceFile(
      '/generated/App.vue.ts',
      [
        '/** @type {import("./types").Types} */',
        "import './esm';",
        "require('./commonjs');",
      ].join('\n'),
      tsModule.ScriptTarget.Latest,
      true,
      tsModule.ScriptKind.TS,
    );
    const records = collectTypeScriptSourceFileImports({
      filePath: sourceFile.fileName,
      sourceFile,
      tsModule,
    });
    expect(summarizeKindAndSpecifier(records)).toEqual([
      { kind: 'jsdoc-import', specifier: './types' },
      { kind: 'static', specifier: './esm' },
      { kind: 'commonjs', specifier: './commonjs' },
    ]);
    expect(isImportDeclaration).toHaveBeenCalled();
    expect(forEachChild).toHaveBeenCalled();
    expect(createScanner).toHaveBeenCalled();
  });

  it('maps directives, comments and syntax to the containing script across mixed line endings', () => {
    const prefix = '<template>😀</template>\r\n<script>\n';
    const sourceText =
      '/// <reference path="./global.d.ts" />\r\n' +
      '/** @type {import("./doc").T} */\r' +
      'import type { T } from "./typed";\n' +
      'require("./runtime");';
    const records = collectTypeScriptSourceTextImports({
      filePath: '/virtual/script.ts',
      lineOffset: 2,
      sourceOffset: prefix.length,
      sourceText,
    });
    expect(
      records.map((record) => [
        record.kind,
        record.line,
        tokenSlice(prefix + sourceText, record),
      ]),
    ).toEqual([
      ['triple-slash-path', 3, '"./global.d.ts"'],
      ['jsdoc-import', 4, '"./doc"'],
      ['import-type', 5, '"./typed"'],
      ['commonjs', 6, '"./runtime"'],
    ]);
  });

  it('keeps full UTF-16 string-token locators and duplicate occurrences stable', () => {
    const sourceText = [
      "const label = '資源😀';",
      "import './shared.css';",
      "import './shared.css';",
      "void import('./shared.css');",
      "type Shared = import('./shared.css').Shared;",
      '',
    ].join('\r\n');
    return withFixtureFiles(
      { 'src/locator.ts': sourceText },
      async ({ files, rootDirectory }) => {
        const imports = collectImportsFromFile(
          files['src/locator.ts'],
          rootDirectory,
        ).filter((record) => record.specifier === './shared.css');
        const actual = imports.map((record) => ({
          kind: record.kind,
          occurrence: record.locator.occurrence,
          token: tokenSlice(sourceText, record),
        }));
        expect(actual).toEqual([
          { kind: 'static', occurrence: 0, token: "'./shared.css'" },
          { kind: 'static', occurrence: 1, token: "'./shared.css'" },
          { kind: 'dynamic', occurrence: 0, token: "'./shared.css'" },
          { kind: 'import-type', occurrence: 0, token: "'./shared.css'" },
        ]);
      },
    );
  });

  it('emits one export record per source literal and preserves statement occurrences', () => {
    const sourceText = [
      "export { first, second } from './shared';",
      "export { third } from './shared';",
      '',
    ].join('\n');
    return withFixtureFiles(
      { 'src/reexports.ts': sourceText },
      async ({ files, rootDirectory }) => {
        const actual = collectImportsFromFile(
          files['src/reexports.ts'],
          rootDirectory,
        ).map((record) => ({
          kind: record.kind,
          occurrence: record.locator.occurrence,
          specifier: record.specifier,
          token: tokenSlice(sourceText, record),
        }));
        expect(actual).toEqual([
          {
            kind: 'export',
            occurrence: 0,
            specifier: './shared',
            token: "'./shared'",
          },
          {
            kind: 'export',
            occurrence: 1,
            specifier: './shared',
            token: "'./shared'",
          },
        ]);
      },
    );
  });

  it.each<{
    expected: { kind: string; line: number; specifier: string }[];
    filePath: string;
    name: string;
    sourceLines: string[];
  }>([
    {
      name: 'collects static, type, export-from, dynamic, and import-type dependencies',
      filePath: 'src/index.tsx',
      sourceLines: [
        "import value from './value';",
        "import type { TypeValue } from './types';",
        "export { otherValue } from './other';",
        "void import('./lazy');",
        "export type Imported = import('./import-type').Imported;",
        'export const all = [value, TypeValue, otherValue];',
      ],
      expected: [
        { kind: 'static', line: 1, specifier: './value' },
        { kind: 'import-type', line: 2, specifier: './types' },
        { kind: 'export', line: 3, specifier: './other' },
        { kind: 'dynamic', line: 4, specifier: './lazy' },
        { kind: 'import-type', line: 5, specifier: './import-type' },
      ],
    },
    {
      name: 'distinguishes type-only export-from declarations from value re-exports',
      filePath: 'src/reexports.ts',
      sourceLines: [
        "export type { Node } from './types';",
        "export type * from './all-types';",
        "export { type Alpha, type Beta } from './inline-types';",
        "export { type Gamma, value } from './mixed';",
        "export * from './values';",
      ],
      expected: [
        { kind: 'export-type', line: 1, specifier: './types' },
        { kind: 'export-type', line: 2, specifier: './all-types' },
        { kind: 'export-type', line: 3, specifier: './inline-types' },
        { kind: 'export', line: 4, specifier: './mixed' },
        { kind: 'export', line: 5, specifier: './values' },
      ],
    },
    {
      name: 'collects CommonJS, require.resolve, import-equals, and literal template dependencies',
      filePath: 'src/commonjs.ts',
      sourceLines: [
        "import Equal = require('./equal');",
        "const cjs = require('./cjs');",
        'const cjsTemplate = require(`./cjs-template`);',
        "const resolved = require.resolve('./resolved');",
        'const resolvedTemplate = require.resolve(`./resolved-template`);',
        'void import(`./lazy-template`);',
        'void import(`./${name}`);',
        'const computed = require(name);',
        "const concatenated = require('./' + name);",
        "const computedResolve = require['resolve']('./computed');",
        'void [Equal, cjs, cjsTemplate, resolved, resolvedTemplate];',
        'void [computed, concatenated, computedResolve];',
      ],
      expected: [
        { kind: 'import-equals', line: 1, specifier: './equal' },
        { kind: 'commonjs', line: 2, specifier: './cjs' },
        { kind: 'commonjs', line: 3, specifier: './cjs-template' },
        { kind: 'require-resolve', line: 4, specifier: './resolved' },
        {
          kind: 'require-resolve',
          line: 5,
          specifier: './resolved-template',
        },
        { kind: 'dynamic', line: 6, specifier: './lazy-template' },
      ],
    },
    {
      name: 'collects dependency pragmas from comments',
      filePath: 'src/comments.ts',
      sourceLines: [
        '/**',
        ' * @type {import("./jsdoc").Thing}',
        ' * @import { Tagged } from "./tagged"',
        ' * @jsxImportSource @emotion/react',
        ' */',
        '// @jest-environment jsdom',
        '// @vitest-environment edge-runtime',
        '// @jest-environment node',
        '/// <reference types="vitest" />',
        '/// <reference path="./ambient.d.ts" />',
        'const value = 1;',
        '// @vitest-environment happy-dom',
        'export { value };',
      ],
      expected: [
        { kind: 'jsdoc-import', line: 2, specifier: './jsdoc' },
        { kind: 'jsdoc-import', line: 3, specifier: './tagged' },
        { kind: 'jsx-import-source', line: 4, specifier: '@emotion/react' },
        {
          kind: 'environment-pragma',
          line: 6,
          specifier: 'jest-environment-jsdom',
        },
        { kind: 'environment-pragma', line: 7, specifier: '@edge-runtime/vm' },
        { kind: 'triple-slash-types', line: 9, specifier: 'vitest' },
        { kind: 'triple-slash-path', line: 10, specifier: './ambient.d.ts' },
      ],
    },
  ])('$name', ({ expected, filePath, sourceLines }) =>
    withFixtureFiles(
      { [filePath]: sourceLines.join('\n') },
      async ({ files, rootDirectory }) => {
        const records = collectImportsFromFile(files[filePath]!, rootDirectory);
        expect(summarizeWithLine(records)).toEqual(expected);
      },
    ),
  );

  it.each<{
    expected: { kind: string; specifier: string }[];
    filePath: string;
    name: string;
    sourceText: string;
  }>([
    {
      name: 'collects import types from declaration files',
      filePath: 'src/import-type.d.ts',
      sourceText: "export type VueModule = typeof import('vue');\n",
      expected: [{ kind: 'import-type', specifier: 'vue' }],
    },
    {
      name: 'collects imports from files with recoverable TypeScript syntax errors',
      filePath: 'src/broken.ts',
      sourceText: [
        "import value from './value';",
        "const cjs = require('./cjs');",
        "const resolved = require.resolve('./resolved');",
        "import Equal = require('./equal');",
        'const = ;',
        'export const kept = value;',
      ].join('\n'),
      expected: [
        { kind: 'static', specifier: './value' },
        { kind: 'commonjs', specifier: './cjs' },
        { kind: 'require-resolve', specifier: './resolved' },
        { kind: 'import-equals', specifier: './equal' },
      ],
    },
  ])('$name', ({ expected, filePath, sourceText }) =>
    withFixtureFiles(
      { [filePath]: sourceText },
      async ({ files, rootDirectory }) => {
        const records = collectImportsFromFile(files[filePath]!, rootDirectory);
        expect(summarizeKindAndSpecifier(records)).toEqual(expected);
      },
    ),
  );

  it('collects only unshadowed require bindings and direct immutable createRequire aliases', () => {
    const sourceText = [
      "import { createRequire as makeRequire } from 'node:module';",
      'const local = makeRequire(import.meta.url);',
      "const direct = require('./global');",
      "const resolved = require.resolve('./global-resolved');",
      "const localValue = local('./local');",
      "const localResolved = local.resolve('./local-resolved');",
      "{ const require = () => null; require('./block-shadow'); }",
      "function parameter(require: (id: string) => unknown) { require('./parameter-shadow'); }",
      "function nested() { const local = () => null; local('./nested-shadow'); }",
      "const transitive = local; transitive('./transitive');",
      "const { resolve } = local; resolve('./destructured');",
      "require['resolve']('./computed');",
      "require?.('./optional');",
      "(0, require)('./indirect');",
      'void [direct, resolved, localValue, localResolved, parameter, nested];',
    ].join('\n');
    const records = collectTypeScriptImports({
      filePath: '/fixture/imports.ts',
      scriptKind: ts.ScriptKind.TS,
      sourceText,
    });
    expect(summarizeTuples(filterCommonJsRecords(records))).toEqual([
      ['commonjs', './global'],
      ['require-resolve', './global-resolved'],
      ['commonjs', './local'],
      ['require-resolve', './local-resolved'],
    ]);
  });

  it.each([
    'var require = () => null;',
    'let require = () => null;',
    'function require() {}',
  ])('keeps static-block bindings local (%s)', (declaration) => {
    const sourceText = [
      'class Scope { static {',
      declaration,
      'require("ignored"); } static { require("./sibling"); } }',
      'require("./outer"); require.resolve("./resolved");',
    ].join('\n');
    const records = collectTypeScriptImports({
      filePath: '/fixture/static.cjs',
      scriptKind: ts.ScriptKind.JS,
      sourceText,
    });
    expect(summarizeTuples(records)).toEqual([
      ['commonjs', './sibling'],
      ['commonjs', './outer'],
      ['require-resolve', './resolved'],
    ]);
  });

  it.each([
    ['hex escape', 'create\\x52equire', 'load'],
    ['identity escape', 'create\\Require', 'load'],
    ['line continuation', 'create\\\nRequire', 'require'],
  ])('recognizes a quoted createRequire import using %s', (_, name, alias) => {
    const records = collectTypeScriptSourceTextImports({
      filePath: '/fixture/escaped.mts',
      sourceText: [
        `import { "${name}" as make } from 'node:module';`,
        `const ${alias} = make(import.meta.url);`,
        `${alias}('./loaded'); ${alias}.resolve('./resolved');`,
      ].join('\n'),
    });
    expect(summarizeTuples(filterCommonJsRecords(records))).toEqual([
      ['commonjs', './loaded'],
      ['require-resolve', './resolved'],
    ]);
  });

  it('preserves lexical createRequire aliases through static-block var scopes', () => {
    const sourceText = [
      'import { createRequire } from "node:module";',
      'const local = createRequire(import.meta.url);',
      'class Scope { static { var local = () => null; local("ignored"); }',
      'static { local("./sibling"); } }',
      'local("./outer"); local.resolve("./resolved");',
    ].join('\n');
    const records = collectTypeScriptImports({
      filePath: '/fixture/static.mjs',
      scriptKind: ts.ScriptKind.JS,
      sourceText,
    }).filter((record) => record.specifier !== 'node:module');
    expect(summarizeTuples(records)).toEqual([
      ['commonjs', './sibling'],
      ['commonjs', './outer'],
      ['require-resolve', './resolved'],
    ]);
  });

  it('excludes imported, declared, and reassigned require bindings during tolerant TypeScript parsing', () => {
    const cases = [
      {
        filePath: '/fixture/shadowed.ts',
        sourceText: [
          "import { require } from './shim';",
          "require('./import-shadow');",
          'function require() {}',
          "require.resolve('./function-shadow');",
        ].join('\n'),
      },
      {
        filePath: '/fixture/fallback.ts',
        sourceText: [
          "import { createRequire } from 'node:module';",
          'const local = createRequire(import.meta.url);',
          "local('./before-reassignment');",
          'local = replacement;',
          "local.resolve('./after-reassignment');",
          'const = ;',
        ].join('\n'),
      },
    ];
    for (const { filePath, sourceText } of cases) {
      const records = collectTypeScriptImports({
        filePath,
        scriptKind: ts.ScriptKind.TS,
        sourceText,
      });
      expect(filterCommonJsRecords(records)).toEqual([]);
    }
  });

  it.each<{
    content: string;
    filePath: string;
    name: string;
    profile?: 'vitepress-markdown';
  }>([
    {
      name: 'rejects standalone framework source App.vue with a stable project-context error',
      filePath: 'App.vue',
      content: 'export {}\n',
    },
    {
      name: 'rejects standalone framework source Page.astro with a stable project-context error',
      filePath: 'Page.astro',
      content: 'export {}\n',
    },
    {
      name: 'rejects standalone framework source Widget.svelte with a stable project-context error',
      filePath: 'Widget.svelte',
      content: 'export {}\n',
    },
    {
      name: 'rejects an explicit framework source profile on the standalone API',
      filePath: 'Page.md',
      content: '# Page\n',
      profile: 'vitepress-markdown',
    },
  ])('$name', ({ content, filePath, profile }) =>
    withFixtureFiles(
      { [filePath]: content },
      async ({ files, rootDirectory }) => {
        const writtenPath = files[filePath]!;
        expect(() =>
          profile === undefined
            ? collectImportsFromFile(writtenPath, rootDirectory)
            : collectImportsFromFile(
                writtenPath,
                rootDirectory,
                undefined,
                profile,
              ),
        ).toThrow(frameworkContextError);
      },
    ),
  );

  it('resolves paths aliases, Vue extensionless imports, and package imports through the shared context', () =>
    withFixtureFiles(
      {
        'src/index.ts': [
          "import App from './App';",
          "import { aliased } from '@internal/aliased';",
          "import { packageImported } from '#package-import';",
          "import { shared } from 'shared';",
          'void App;',
          'void aliased;',
          'void packageImported;',
          'void shared;',
        ].join('\n'),
        'src/App.vue': '<script />\n',
        'src/internal/aliased.ts': 'export const aliased = 1;\n',
        'src/package-import.ts': 'export const packageImported = 1;\n',
        'shared.ts': 'export const shared = 1;\n',
        'package.json': JSON.stringify({
          imports: { '#package-import': './src/package-import.ts' },
          type: 'module',
        }),
        'tsconfig.json': emptyTsconfig,
        'node_modules/shared/package.json': JSON.stringify({
          name: 'shared',
          types: './index.d.ts',
        }),
        'node_modules/shared/index.d.ts':
          'export declare const shared: number;\n',
      },
      async ({ files, rootDirectory }) => {
        const context = createImportAnalysisContext();
        const compilerOptions = {
          baseUrl: rootDirectory,
          moduleResolution: 99,
          paths: { '@internal/*': ['src/internal/*'] },
        };
        const checkerContext = {
          checkerPresets: [],
          configPath: files['tsconfig.json'],
          extensions: ['.ts', '.tsx', '.js', '.jsx', '.vue'],
        };
        const cases: readonly (readonly [string, string])[] = [
          ['./App', files['src/App.vue']],
          ['@internal/aliased', files['src/internal/aliased.ts']],
          ['#package-import', files['src/package-import.ts']],
          ['shared', files['shared.ts']],
        ];
        for (const [specifier, expectedPath] of cases) {
          const resolved = resolveInternalImport(
            specifier,
            files['src/index.ts'],
            compilerOptions,
            checkerContext,
            context,
          );
          expectResolvedPath(resolved, expectedPath);
        }
      },
    ));

  it('falls back to TypeScript resolution for module suffixes', () =>
    withFixtureFiles(
      {
        'src/index.ts': "import { feature } from './feature';\nvoid feature;\n",
        'src/feature.ts': 'export const feature = "default";\n',
        'src/feature.native.ts': 'export const feature = "native";\n',
      },
      async ({ files }) => {
        const resolved = resolveInternalImport(
          './feature',
          files['src/index.ts'],
          { moduleSuffixes: ['.native', ''] },
          { checkerPresets: [], extensions: ['.ts'] },
          createImportAnalysisContext(),
        );
        expectResolvedPath(resolved, files['src/feature.native.ts']);
      },
    ));

  it('uses compiler custom conditions when resolving package exports with Oxc', () =>
    withFixtureFiles(
      {
        'src/index.ts': "import { value } from 'conditional';\nvoid value;\n",
        'node_modules/conditional/src/index.ts':
          'export const value = "source";\n',
        'node_modules/conditional/dist/index.js':
          'export const value = "dist";\n',
        'node_modules/conditional/package.json': JSON.stringify({
          exports: {
            '.': { source: './src/index.ts', default: './dist/index.js' },
          },
          name: 'conditional',
          type: 'module',
        }),
        'tsconfig.json': emptyTsconfig,
      },
      async ({ files }) => {
        const context = createImportAnalysisContext();
        const bundlerCompilerOptions = {
          moduleResolution: ts.ModuleResolutionKind.Bundler,
        };
        const checkerContext = {
          checkerPresets: [],
          configPath: files['tsconfig.json'],
          extensions: ['.ts', '.js'],
        };
        const defaultResolved = resolveInternalImport(
          'conditional',
          files['src/index.ts'],
          bundlerCompilerOptions,
          checkerContext,
          context,
        );
        expectResolvedPath(
          defaultResolved,
          files['node_modules/conditional/dist/index.js'],
        );
        const customResolved = resolveInternalImport(
          'conditional',
          files['src/index.ts'],
          { ...bundlerCompilerOptions, customConditions: ['source'] },
          checkerContext,
          context,
        );
        expectResolvedPath(
          customResolved,
          files['node_modules/conditional/src/index.ts'],
        );
      },
    ));

  it('keeps JavaScript package entry extensions in Oxc runtime resolution', () =>
    withFixtureFiles(
      {
        'src/index.ts': "import value from 'lodash.kebabcase';\nvoid value;\n",
        'node_modules/lodash.kebabcase/index.js':
          'module.exports = value => value;\n',
        'node_modules/lodash.kebabcase/package.json': JSON.stringify({
          main: './index.js',
          name: 'lodash.kebabcase',
        }),
        'tsconfig.json': tsconfig({
          module: 'ESNext',
          moduleResolution: 'bundler',
        }),
      },
      async ({ files }) => {
        const resolved = resolveModuleNameWithOxc({
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
          },
          containingFile: files['src/index.ts'],
          context: {
            checkerPresets: ['tsc'],
            configPath: files['tsconfig.json'],
            extensions: ['.ts', '.tsx', '.d.ts'],
          },
          specifier: 'lodash.kebabcase',
        });
        expectResolvedPath(
          resolved,
          files['node_modules/lodash.kebabcase/index.js'],
        );
      },
    ));

  it('uses legacy package lookup for node10 instead of package exports conditions', () =>
    withFixtureFiles(
      {
        'src/index.ts':
          "import { value } from 'legacy-conditional';\nvoid value;\n",
        'node_modules/legacy-conditional/src/index.ts':
          'export const value = "source";\n',
        'node_modules/legacy-conditional/dist/export.js':
          'export const value = "export";\n',
        'node_modules/legacy-conditional/dist/main.js':
          'export const value = "main";\n',
        'node_modules/legacy-conditional/package.json': JSON.stringify({
          exports: {
            '.': { source: './src/index.ts', default: './dist/export.js' },
          },
          main: './dist/main.js',
          name: 'legacy-conditional',
          type: 'module',
        }),
        'tsconfig.json': tsconfig({ moduleResolution: 'node10' }),
      },
      async ({ files }) => {
        const node10CompilerOptions = {
          customConditions: ['source'],
          moduleResolution: ts.ModuleResolutionKind.Node10,
        };
        const checkerContext = {
          checkerPresets: [],
          configPath: files['tsconfig.json'],
          extensions: ['.ts', '.js'],
        };
        const expectedMainPath =
          files['node_modules/legacy-conditional/dist/main.js'];
        const oxcResolved = resolveModuleNameWithOxc({
          compilerOptions: node10CompilerOptions,
          containingFile: files['src/index.ts'],
          context: checkerContext,
          specifier: 'legacy-conditional',
        });
        expectResolvedPath(oxcResolved, expectedMainPath);
        const internalResolved = resolveInternalImport(
          'legacy-conditional',
          files['src/index.ts'],
          node10CompilerOptions,
          checkerContext,
          createImportAnalysisContext(),
        );
        expectResolvedPath(internalResolved, expectedMainPath);
      },
    ));

  it('uses explicit Oxc tsconfig paths without sharing resolver cache entries', () =>
    withFixtureFiles(
      {
        'src/index.ts': "import { value } from '@target';\nvoid value;\n",
        'first.ts': 'export const value = "first";\n',
        'second.ts': 'export const value = "second";\n',
        'tsconfig.first.json': targetPathsTsconfig('./first.ts'),
        'tsconfig.second.json': targetPathsTsconfig('./second.ts'),
      },
      async ({ files }) => {
        const context = createImportAnalysisContext();
        const cases: readonly (readonly [string, string])[] = [
          [files['tsconfig.first.json'], files['first.ts']],
          [files['tsconfig.second.json'], files['second.ts']],
        ];
        for (const [configPath, expectedPath] of cases) {
          const resolved = resolveInternalImport(
            '@target',
            files['src/index.ts'],
            {},
            { checkerPresets: [], configPath, extensions: ['.ts'] },
            context,
          );
          expectResolvedPath(resolved, expectedPath);
        }
      },
    ));

  it('prefers the resolver config path over the graph config path for Oxc', () =>
    withFixtureFiles(
      {
        'src/index.ts': "import { value } from '@target';\nvoid value;\n",
        'companion.ts': 'export const value = "companion";\n',
        'dts.ts': 'export const value = "dts";\n',
        'tsconfig.lib.dts.json': targetPathsTsconfig('./dts.ts'),
        'tsconfig.lib.json': targetPathsTsconfig('./companion.ts'),
      },
      async ({ files }) => {
        const resolved = resolveInternalImport(
          '@target',
          files['src/index.ts'],
          {},
          {
            checkerPresets: [],
            configPath: files['tsconfig.lib.dts.json'],
            extensions: ['.ts'],
            resolverConfigPath: files['tsconfig.lib.json'],
          },
          createImportAnalysisContext(),
        );
        expectResolvedPath(resolved, files['companion.ts']);
      },
    ));

  it('throws when Oxc resolution is missing an importer tsconfig configPath', () =>
    withFixtureFiles(
      { 'src/index.ts': "import { value } from 'missing';\nvoid value;\n" },
      async ({ files }) => {
        expect(() =>
          resolveModuleNameWithOxc({
            compilerOptions: {},
            containingFile: files['src/index.ts'],
            context: { checkerPresets: [], extensions: ['.ts'] },
            specifier: 'missing',
          }),
        ).toThrow(/Oxc resolution requires the importer tsconfig configPath/u);
      },
    ));

  it('keeps import collection caches private to an analysis context', () =>
    withFixtureFiles(
      { 'src/index.ts': "import { first } from './first';\nvoid first;\n" },
      async ({ files, rootDirectory, write }) => {
        const filePath = files['src/index.ts'];
        const metrics = createTestMetricsRecorder();
        const context = createImportAnalysisContext({ metrics });
        const readSpecifiers = (
          analysisContext: ReturnType<typeof createImportAnalysisContext>,
        ) =>
          analysisContext
            .collectImportsFromFile(filePath, rootDirectory)
            .map((item) => item.specifier);

        expect(readSpecifiers(context)).toEqual(['./first']);
        await write(
          'src/index.ts',
          "import { second } from './second';\nvoid second;\n",
        );
        expect(readSpecifiers(context)).toEqual(['./first']);
        expect(readSpecifiers(createImportAnalysisContext())).toEqual([
          './second',
        ]);

        expect(metricCount(metrics, 'source-read')).toBe(1);
        expect(metricCount(metrics, 'source-parse')).toBe(1);
        expect(metricCount(metrics, 'provider-cache-miss', 'imports')).toBe(1);
        expect(metricCount(metrics, 'provider-cache-hit', 'imports')).toBe(1);
      },
    ));

  it('keeps module resolution caches private to an analysis context', () =>
    withFixtureFiles(
      {
        'src/index.ts': "import { missing } from './missing';\nvoid missing;\n",
        'tsconfig.json': emptyTsconfig,
      },
      async ({ files, write }) => {
        const indexPath = files['src/index.ts'];
        const compilerOptions = {};
        const checkerContext = {
          checkerPresets: [],
          configPath: files['tsconfig.json'],
          extensions: ['.ts'],
        };
        const metrics = createTestMetricsRecorder();
        const context = createImportAnalysisContext({ metrics });

        expect(
          context.resolveInternalImport(
            './missing',
            indexPath,
            compilerOptions,
            checkerContext,
          ),
        ).toBeNull();
        const missingPath = await write(
          'src/missing.ts',
          'export const missing = 1;\n',
        );
        expect(
          context.resolveInternalImport(
            './missing',
            indexPath,
            compilerOptions,
            checkerContext,
          ),
        ).toBeNull();

        expect(metricCount(metrics, 'import-resolution-cache-miss')).toBe(1);
        expect(metricCount(metrics, 'import-resolution-cache-hit')).toBe(1);
        const freshResolved = resolveInternalImport(
          './missing',
          indexPath,
          compilerOptions,
          checkerContext,
        );
        expectResolvedPath(freshResolved, missingPath);
      },
    ));

  it('prefilters non-candidate property and optional calls without preparing CommonJS bindings', () => {
    const sourceText = Array.from(
      { length: 64 },
      (_, index) =>
        `console.log('msg-${index}'); map.get('key-${index}'); obj?.resolve('opt-${index}'); require?.('opt-req-${index}');`,
    ).join('\n');
    const { forEachChild, records, sourceFile } =
      collectRequireImportsWithWalkSpy(
        '/virtual/non-candidates.ts',
        sourceText,
      );
    expect(records).toEqual([]);
    // Only the single collection traversal runs; prepareRequireBindings does not add a second scope-building pass.
    let singleWalkNodes = 0;
    const walk = (node: ts.Node): void => {
      singleWalkNodes += 1;
      ts.forEachChild(node, walk);
    };
    walk(sourceFile);
    expect(forEachChild.mock.calls.length).toBeLessThanOrEqual(singleWalkNodes);
  });

  it.each(['types.d.ts', 'types.d.mts', 'types.d.cts'])(
    'retains require() calls inside declaration files (%s)',
    (fileName) => {
      const records = collectTypeScriptSourceTextImports({
        filePath: `/virtual/${fileName}`,
        sourceText:
          'export declare class Derived extends require("pkg").Base {}\n',
      });
      expect(summarizeKindAndSpecifier(records)).toEqual([
        { kind: 'commonjs', specifier: 'pkg' },
      ]);
    },
  );

  it('locates the exact module literal span in JSDoc @import tags when binding name matches specifier', () => {
    const sourceText = [
      "/** @import { x } from 'x' */",
      "/** @import * as pkg from 'pkg' */",
      'export const value = 1;',
      '',
    ].join('\n');
    const records = collectTypeScriptSourceTextImports({
      filePath: '/virtual/jsdoc-tag.ts',
      sourceText,
    });
    const actual = records.map((record) => ({
      kind: record.kind,
      specifier: record.specifier,
      token: tokenSlice(sourceText, record),
      start: record.locator.sourceStart,
      end: record.locator.sourceEnd,
    }));
    expect(actual).toEqual([
      {
        kind: 'jsdoc-import',
        specifier: 'x',
        token: "'x'",
        start: 23,
        end: 26,
      },
      {
        kind: 'jsdoc-import',
        specifier: 'pkg',
        token: "'pkg'",
        start: 56,
        end: 61,
      },
    ]);
  });

  it('skips scanner and preProcessFile for sources without comments and reuses SourceFile triple-slash directives', () => {
    const createScanner = vi.fn(ts.createScanner);
    const preProcessFile = vi.fn(ts.preProcessFile);
    const tsModule = {
      ...ts,
      createScanner,
      preProcessFile,
    } as unknown as typeof ts;

    const plainSource =
      "import { a } from './a.js';\nexport const x = a + 1;\n";
    expect(
      collectCommentImports({
        filePath: '/virtual/plain.ts',
        sourceText: plainSource,
        getLineStarts: createLineStartsGetter(plainSource),
        tsModule,
      }),
    ).toEqual([]);
    expect(createScanner).not.toHaveBeenCalled();
    expect(preProcessFile).not.toHaveBeenCalled();

    const directiveText = [
      '/// <reference path="./ambient.d.ts" />',
      '/// <reference types="vitest" />',
      '// @vitest-environment edge-runtime',
      'import { a } from "./a.js";',
      '// @jest-environment jsdom',
      'export const x = a;',
    ].join('\r\n');
    const sourceFile = ts.createSourceFile(
      '/virtual/directives.ts',
      directiveText,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const fromFile = collectTypeScriptSourceFileImports({
      filePath: sourceFile.fileName,
      sourceFile,
      tsModule,
    });
    expect(preProcessFile).not.toHaveBeenCalled();
    // Single-pass comment scan replaces the prior double-scanner pass.
    expect(createScanner).toHaveBeenCalledTimes(1);
    expect(
      fromFile.map((record) => ({
        kind: record.kind,
        line: record.line,
        specifier: record.specifier,
        ...(record.kind !== 'environment-pragma' && {
          token: tokenSlice(directiveText, record),
        }),
      })),
    ).toEqual([
      {
        kind: 'triple-slash-path',
        line: 1,
        specifier: './ambient.d.ts',
        token: '"./ambient.d.ts"',
      },
      {
        kind: 'triple-slash-types',
        line: 2,
        specifier: 'vitest',
        token: '"vitest"',
      },
      {
        kind: 'environment-pragma',
        line: 3,
        specifier: '@edge-runtime/vm',
      },
      {
        kind: 'static',
        line: 4,
        specifier: './a.js',
        token: '"./a.js"',
      },
    ]);
  });

  it('skips scanner for code-only import() with triple-slash comments and preserves Unicode-escaped require aliases', () => {
    const createScanner = vi.fn(ts.createScanner);
    const tsModule = { ...ts, createScanner } as unknown as typeof ts;
    const codeOnlyText = [
      '/// <reference path="./ambient.d.ts" />',
      "export const load = () => import('./widget.js');",
      "const formatted = format('hello');",
    ].join('\n');
    const codeOnlyImports = collectTypeScriptSourceTextImports({
      filePath: '/virtual/code-only.mts',
      sourceText: codeOnlyText,
      tsModule,
    });
    expect(createScanner).not.toHaveBeenCalled();
    expect(summarizeKindAndSpecifier(codeOnlyImports)).toEqual([
      { kind: 'triple-slash-path', specifier: './ambient.d.ts' },
      { kind: 'dynamic', specifier: './widget.js' },
    ]);

    // Trailing JSDoc comment after function bodies must still be collected.
    const trailingComment = [
      "const value = require('./first.cjs');",
      'function helper() { return value; }',
      "/** @import { Late } from './late.js' */",
    ].join('\n');
    expect(
      summarizeKindAndSpecifier(
        collectTypeScriptSourceTextImports({
          filePath: '/virtual/trailing.cjs',
          sourceText: trailingComment,
        }),
      ),
    ).toEqual([
      { kind: 'commonjs', specifier: './first.cjs' },
      { kind: 'jsdoc-import', specifier: './late.js' },
    ]);

    // Unicode-escaped createRequire and require identifiers must fall back to full scope tracking.
    const escapedText = [
      "import { create\\u0052equire as loadReq } from 'node:module';",
      'const alias = loadReq(import.meta.url);',
      "const a = alias('./from-escaped-create-require');",
      "const b = \\u0072equire('./from-escaped-require');",
      'void [a, b];',
    ].join('\n');
    const escapedRecords = collectTypeScriptSourceTextImports({
      filePath: '/virtual/escaped.mts',
      sourceText: escapedText,
    });
    expect(summarizeTuples(filterCommonJsRecords(escapedRecords))).toEqual([
      ['commonjs', './from-escaped-create-require'],
      ['commonjs', './from-escaped-require'],
    ]);
  });
});
