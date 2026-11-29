import assert from 'node:assert/strict';
import { afterAll, bench } from 'vitest';
import type {
  ImportRecord,
  ImportRecordKind,
} from '../src/core/import-analysis/records';
import { collectTypeScriptSourceTextImports } from '../src/core/import-analysis/typescript-imports';

type ExpectedOccurrence = readonly [
  line: number,
  kind: ImportRecordKind,
  specifier: string,
  occurrence?: number,
];

function sourceFixture(
  filePath: string,
  lines: readonly string[],
  endings: '\n' | '\r\n',
  occurrences: readonly ExpectedOccurrence[],
) {
  const sourceText = [...lines, ''].join(endings);
  const expected = occurrences.map(
    ([line, kind, specifier, occurrence = 0]): ImportRecord => {
      const token = `'${specifier}'`;
      const column = lines[line - 1].indexOf(token);
      assert.notEqual(column, -1);
      const sourceStart =
        lines.slice(0, line - 1).join(endings).length +
        (line > 1 ? endings.length : 0) +
        column;
      return {
        domain: 'typescript',
        filePath,
        kind,
        line,
        locator: {
          occurrence,
          sourceStart,
          sourceEnd: sourceStart + token.length,
        },
        specifier,
      };
    },
  );
  return { source: { filePath, sourceText }, expected };
}

const fixtures = Array.from({ length: 12 }, (_, index) => {
  const directory = `packages/feature-${index}/src`;
  const helpers = Array.from(
    { length: 24 },
    (_, helper) =>
      `function transform${helper}(value) { return Math.min(value, ${index + helper}); }`,
  );
  return [
    sourceFixture(
      `${directory}/index.mts`,
      [
        "/// <reference path='./ambient.d.ts' />",
        "import { load } from './config.js';",
        "import './config.js';",
        "import type { Config } from './config.js';",
        "export { render } from './render.js';",
        "export const loadWidget = () => import('./widget.js');",
        "export const preloadWidget = () => import('./widget.js');",
        "export type Theme = import('./theme.js').Theme;",
        'export const loadOther = (path: string) => import(path);',
        ...helpers,
      ],
      '\n',
      [
        [1, 'triple-slash-path', './ambient.d.ts'],
        [2, 'static', './config.js'],
        [3, 'static', './config.js', 1],
        [4, 'import-type', './config.js'],
        [5, 'export', './render.js'],
        [6, 'dynamic', './widget.js'],
        [7, 'dynamic', './widget.js', 1],
        [8, 'import-type', './theme.js'],
      ],
    ),
    sourceFixture(
      `${directory}/runner.cjs`,
      [
        "/** @import { Config } from './types.js' */",
        "const config = require('./config.cjs');",
        "const location = require.resolve('./config.cjs');",
        "const plugin = require('./plugin.cjs');",
        "module.exports = { config, location, plugin, again: require('./config.cjs') };",
        "function withLoader(require) { return require('./shadowed.cjs'); }",
        "const ignored = { require: () => null }.require('./property.cjs');",
        ...helpers,
      ],
      '\r\n',
      [
        [1, 'jsdoc-import', './types.js'],
        [2, 'commonjs', './config.cjs'],
        [3, 'require-resolve', './config.cjs'],
        [4, 'commonjs', './plugin.cjs'],
        [5, 'commonjs', './config.cjs', 1],
      ],
    ),
  ];
}).flat();

const result: { imports?: ImportRecord[][] } = {};

bench('collect imports from mixed TypeScript and CommonJS source text', () => {
  result.imports = fixtures.map(({ source }) =>
    collectTypeScriptSourceTextImports(source),
  );
});

afterAll(() => {
  assert.deepStrictEqual(
    result.imports,
    fixtures.map(({ expected }) => expected),
  );
});
