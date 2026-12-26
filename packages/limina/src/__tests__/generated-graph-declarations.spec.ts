import { parseProject } from '#core/import-graph/context';
import { compareCodeUnits } from '#utils/collections';
import { existsSync } from 'node:fs';
import { link, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { projectCompilationPrerequisite } from '../core/build-graph/compilation-prerequisite';
import { VueSemanticContextManager } from '../core/vue-semantic/context';
import { collectVueRequestInventory } from '../core/vue-semantic/request-inventory';
import { summarizeCompilationObligation } from '../domain/analysis/native-obligation';
import { solutionConfig } from './helpers/fixture-config';
import { stringifyConfig as json, writeText } from './helpers/fixture-files';
import {
  bundlerOptions,
  compositeOptions,
  createFixture,
  edgePairs,
  execFileAsync,
  filesConfig,
  linkInstalledPackage,
  requireFromTest,
  runCheckerBuild,
  STANDARD_COMPILER_OPTIONS,
  tsConfig,
  withFixture,
} from './helpers/generated-graph-fixture';
import { observeNativeIssuance } from './helpers/issued-observation';
import { toPortablePath } from './helpers/path';

const observed = observeNativeIssuance();

function declarationPolicyFiles(
  shared = 'export interface Value { value: string }\n',
): Record<string, string> {
  const options = {
    module: 'ESNext',
    moduleResolution: 'bundler',
    target: 'ES2023',
    types: [],
    strict: true,
  };
  return {
    'packages/a/package.json': json({ name: '@example/a', private: true }),
    'packages/b/package.json': json({ name: '@example/b', private: true }),
    'packages/a/tsconfig.json': filesConfig(['a.ts'], options),
    'packages/b/tsconfig.json': filesConfig(['b.d.ts'], options),
    'packages/a/a.ts':
      'import type { Value } from "../b/b"; export type Result = Value;\n',
    'packages/b/b.d.ts': shared,
  };
}

function sharedDeclarationPolicyFiles(): Record<string, string> {
  const files = declarationPolicyFiles();
  delete files['packages/b/package.json'];
  return {
    ...files,
    'packages/b2/tsconfig.json': filesConfig(['../b/b.d.ts'], { types: [] }),
  };
}

describe('declaration configuration governance', () => {
  it('preserves framework checking of local ambient declarations without an external delegation', async () => {
    await withFixture(
      {
        'packages/a/tsconfig.json': tsConfig(['src/**/*'], {
          skipLibCheck: true,
        }),
        'packages/a/src/App.vue':
          '<script setup lang="ts">import css from "./theme.css"; const value = css;</script><template>{{value}}</template>',
        'packages/a/src/theme.css': '.theme {}',
        'packages/a/src/client.d.ts':
          'declare module "*.css" { const value: string; export default value; }',
      },
      async (fixture) => {
        fixture.config.regions!.checkers = {
          'vue-tsc': { include: ['packages/a/tsconfig.json'] },
        };

        const graph = await fixture.prepare();
        expect(graph.dependencyEdges).toEqual([]);
        expect(graph.dependencyAnalysis?.declarationContexts).toEqual([
          expect.objectContaining({
            selection: {
              state: 'local',
              config: fixture.path('packages/a/tsconfig.json'),
            },
          }),
        ]);
        await writeText(
          fixture.path('packages/a/tsconfig.json'),
          json({
            compilerOptions: {
              ...STANDARD_COMPILER_OPTIONS,
              skipLibCheck: true,
            },
            include: ['src/**/*'],
            liminaOptions: {
              declarationContexts: [
                {
                  file: './src/client.d.ts',
                  config: '../missing/tsconfig.json',
                },
              ],
            },
          }),
        );
        const fallback = await fixture.prepare();
        expect(fallback.dependencyAnalysis?.declarationContexts).toEqual(
          graph.dependencyAnalysis?.declarationContexts?.map((decision) =>
            expect.objectContaining({
              kind: decision.kind,
              selection: decision.selection,
            }),
          ),
        );
        expect(fallback.dependencyAnalysis?.diagnostics).toContainEqual(
          expect.stringContaining('invalid declarationContexts choice'),
        );
      },
    );
  });
  it.each([false, true])(
    'references a unique pure declaration owner without manufacturing an emit obligation (outputs=%s)',
    async (outputs) => {
      const files = declarationPolicyFiles();
      const aConfig = JSON.parse(files['packages/a/tsconfig.json']!);
      aConfig.compilerOptions.skipLibCheck = true;
      aConfig.files.push('unconsumed.d.ts');
      if (outputs) {
        aConfig.liminaOptions = { outputs: {} };
        const bConfig = JSON.parse(files['packages/b/tsconfig.json']!);
        bConfig.liminaOptions = { outputs: {} };
        files['packages/b/tsconfig.json'] = json(bConfig);
      }
      files['packages/a/tsconfig.json'] = json(aConfig);
      files['packages/a/unconsumed.d.ts'] = 'export interface Unconsumed {}';
      await withFixture(files, async (fixture) => {
        const graph = await fixture.prepare();
        expect(edgePairs(graph)).toEqual([
          [
            fixture.path('packages/a/tsconfig.json'),
            fixture.path('packages/b/tsconfig.json'),
          ],
        ]);
        expect(graph.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        const a = graph.dependencyAnalysis?.declarationContexts?.find(
          (decision) =>
            decision.consumerConfig ===
              fixture.path('packages/a/tsconfig.json') &&
            decision.file.lexicalPath === fixture.path('packages/b/b.d.ts'),
        );
        expect(a?.selection).toEqual({
          state: 'selected',
          config: fixture.path('packages/b/tsconfig.json'),
          basis: 'unique-coverage',
        });
        const snapshot = graph
          .dependencyAnalysis!.nativeEvidence!.map(observed)
          .find(({ snapshot }) =>
            snapshot.contexts.some((context) => context.id === a!.contextId),
          )!.snapshot;
        expect(
          snapshot.resolutions.some(
            (resolution) =>
              resolution.target?.lexicalPath ===
                fixture.path('packages/b/b.d.ts') &&
              resolution.compilerLoad === 'loaded',
          ),
        ).toBe(false);
        expect(
          snapshot.obligations
            .filter(
              (obligation) => obligation.consumerContextId === a!.contextId,
            )
            .some(
              (obligation) =>
                summarizeCompilationObligation(obligation) !== 'not-required',
            ),
        ).toBe(false);
        await runCheckerBuild(
          fixture.rootDir,
          graph.checkerEntries.get('tsc')!,
        );
      });
    },
  );

  it('uses the owner paths and keeps the implementation obligation on the owner', async () => {
    const files = declarationPolicyFiles(
      'import type { Value } from "@ctx"; export type { Value };\n',
    );
    files['packages/c/package.json'] = json({
      name: '@example/c',
      private: true,
    });
    files['packages/c/c.ts'] = 'export interface Value { value: string }\n';
    files['packages/c/tsconfig.json'] = filesConfig(['c.ts'], {
      module: 'ESNext',
      moduleResolution: 'bundler',
      types: [],
      lib: ['es5'],
    });
    for (const [name, target] of [
      ['a', '../wrong.ts'],
      ['b', '../c/c.ts'],
    ]) {
      const key = `packages/${name}/tsconfig.json`;
      const config = JSON.parse(files[key]!);
      config.compilerOptions.paths = { '@ctx': [target] };
      files[key] = json(config);
    }
    await withFixture(files, async (fixture) => {
      const graph = await fixture.prepare();
      expect(edgePairs(graph)).toEqual([
        [
          fixture.path('packages/a/tsconfig.json'),
          fixture.path('packages/b/tsconfig.json'),
        ],
        [
          fixture.path('packages/b/tsconfig.json'),
          fixture.path('packages/c/tsconfig.json'),
        ],
      ]);
      expect(graph.dependencyAnalysis?.declarationValidation?.state).toBe(
        'admitted',
      );
      await runCheckerBuild(fixture.rootDir, graph.checkerEntries.get('tsc')!);
    });
  });

  it.each(['shared', 'direct', 'uncovered-shadow'])(
    'uses the chosen shared root environment and preserves an independent consumer request (%s)',
    async (input) => {
      const hasDirectRequest = input === 'direct';
      const shared = 'shared/env.d.ts';
      const unit = (name: string, target: string) =>
        json({
          compilerOptions: {
            ...STANDARD_COMPILER_OPTIONS,
            paths: { logical: [`./${target}/index.ts`] },
          },
          files: [`${name}/index.ts`, shared],
          ...(name === 'a' && {
            liminaOptions: {
              declarationContexts: [
                { file: './shared/env.d.ts', config: './tsconfig.b.json' },
              ],
            },
          }),
        });
      await withFixture(
        {
          'tsconfig.json': json({
            files: [],
            references: ['a', 'b', 'c', 'd'].map((name) => ({
              path: `./tsconfig.${name}.json`,
            })),
          }),
          'tsconfig.a.json': unit(
            'a',
            input === 'uncovered-shadow' ? 'unowned' : 'c',
          ),
          'tsconfig.b.json': unit('b', 'd'),
          'tsconfig.c.json': filesConfig(
            ['c/index.ts'],
            STANDARD_COMPILER_OPTIONS,
          ),
          'tsconfig.d.json': filesConfig(
            ['d/index.ts'],
            STANDARD_COMPILER_OPTIONS,
          ),
          [shared]:
            'import type { Value } from "logical"; declare global { type Shared = Value }',
          'a/index.ts': hasDirectRequest
            ? 'export type { Value } from "logical";'
            : 'export type Use = Shared;',
          'b/index.ts': 'export type Use = Shared;',
          'c/index.ts': 'export type Value = "c";',
          'unowned/index.ts': 'export type Value = 12;',
          'd/index.ts': 'export type Value = "d";',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            tsc: { include: ['tsconfig.json'] },
          };

          const graph = await fixture.prepare();
          expect(graph.dependencyAnalysis?.complete).toBe(true);
          const config = (name: string) =>
            fixture.path(`tsconfig.${name}.json`);
          expect(edgePairs(graph)).toEqual(
            [
              ['a', 'b'],
              ...(hasDirectRequest ? [['a', 'c']] : []),
              ['b', 'd'],
            ].map(([from, to]) => [config(from!), config(to!)]),
          );
          const receipt =
            graph.dependencyAnalysis!.declarationValidation!.receipts.find(
              (item) => item.sourceConfig === config('a'),
            )!;
          expect(receipt.mappings).toContainEqual(
            expect.objectContaining({
              file: fixture.path(shared),
              sourceConfig: config('b'),
              loaded: true,
            }),
          );
          expect(receipt.requests).toContainEqual(
            expect.objectContaining({
              file: fixture.path(shared),
              specifier: 'logical',
              target: fixture.path('d/index.ts'),
            }),
          );
        },
      );
    },
  );

  it('requires an explicit choice for shared declarations', async () => {
    const files = sharedDeclarationPolicyFiles();
    await withFixture(files, async (fixture) => {
      await expect(fixture.prepare()).rejects.toThrow(
        'Choose a declaration context',
      );
      const a = JSON.parse(files['packages/a/tsconfig.json']!);
      a.liminaOptions = {
        declarationContexts: [
          { file: '../b/b.d.ts', config: '../b/tsconfig.json' },
        ],
      };
      await writeText(fixture.path('packages/a/tsconfig.json'), json(a));
      const selected = await fixture.prepare();
      expect(selected.dependencyAnalysis?.declarationValidation?.state).toBe(
        'admitted',
      );
    });
  });

  it.each([
    ['consumer', 'a', 'b2'],
    ['owner', 'b2', 'b'],
  ])(
    'keeps selected providers after implicit references on the %s',
    async (_label, source, target) => {
      const files = sharedDeclarationPolicyFiles();
      files['packages/b/b.d.ts'] = 'export { value } from "model";';
      files['packages/a/a.ts'] =
        'import { value } from "../b/b"; export const result = value;';
      for (const name of ['a', 'b', 'b2']) {
        const key = `packages/${name}/tsconfig.json`;
        const config = JSON.parse(files[key]!);
        config.compilerOptions = {
          ...STANDARD_COMPILER_OPTIONS,
          skipDefaultLibCheck: true,
          paths: { model: [`../../node_modules/model-${name}/index.d.ts`] },
        };
        config.liminaOptions = {
          outputs: { rootDir: name === 'b2' ? '..' : '.' },
        };
        files[key] = json(config);
        files[`node_modules/model-${name}/package.json`] = json({
          name: `model-${name}`,
          types: 'index.d.ts',
        });
        files[`node_modules/model-${name}/index.d.ts`] =
          `export declare const value: "${name}";`;
      }
      const a = JSON.parse(files['packages/a/tsconfig.json']!);
      a.liminaOptions = {
        ...a.liminaOptions,
        declarationContexts: [
          { file: '../b/b.d.ts', config: '../b/tsconfig.json' },
        ],
      };
      files['packages/a/tsconfig.json'] = json(a);
      await withFixture(files, async (fixture) => {
        const selected = await fixture.prepare();
        expect(selected.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        const key = `packages/${source}/tsconfig.json`;
        const competing = JSON.parse(files[key]!);
        competing.liminaOptions = {
          ...competing.liminaOptions,
          implicitRefs: [
            {
              path: `../${target}/tsconfig.json`,
              reason: 'Additional required project',
            },
          ],
        };
        await writeText(fixture.path(key), json(competing));
        const candidate = await fixture.prepare();
        expect(candidate.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        if (source !== 'a') return;
        const config = (name: string) =>
          fixture.path(`packages/${name}/tsconfig.json`);
        const dts = (name: string) =>
          candidate.sourceToDts.get('tsc')!.get(config(name))!;
        const output = (name: string) =>
          candidate.configToOutputBuild.get('tsc')!.get(config(name))!.path;
        const compiler = requireFromTest.resolve('typescript/bin/tsc');
        for (const project of [dts, output]) {
          const generated = project('a');
          const parsed = parseProject(fixture.config, generated);
          expect([...parsed.references]).toEqual([project('b2'), project('b')]);
          await runCheckerBuild(fixture.rootDir, generated, compiler);
          const emitted = await readFile(
            path.join(parsed.options.declarationDir!, 'a.d.ts'),
            'utf8',
          );
          expect(emitted).toContain('const result: "b"');
        }
      });
    },
  );
});

describe('declaration context candidate legality', () => {
  it('qualifies every declaration request in a shared importer before using the reference map', async () => {
    const options = { ...bundlerOptions, noLib: true };
    const first = [
      'export type Before = "../b/other";',
      'import type { Value } from /* provider */ "../b/b";',
      'export const unrelated = "../b/other";',
      '',
    ].join('\n');
    await withFixture(
      {
        ...declarationPolicyFiles(),
        'packages/a/tsconfig.json': filesConfig(['a.ts'], options),
        'packages/b/tsconfig.json': filesConfig(
          ['b.d.ts', 'other.d.ts'],
          options,
        ),
        'packages/a/a.ts': `${first}export type { Other } from /* re-export */ "../b/other";`,
        'packages/b/other.d.ts': 'export interface Other { n: number }',
      },
      async (fixture) => {
        const prepare = async () => {
          const graph = await fixture.prepare();
          const receipt =
            graph.dependencyAnalysis!.declarationValidation!.receipts.find(
              (item) =>
                item.sourceConfig === fixture.path('packages/a/tsconfig.json'),
            )!;
          expect(
            receipt.mappings
              .filter((item) => item.loaded)
              .map((item) => item.file)
              .sort(compareCodeUnits),
          ).toEqual([
            fixture.path('packages/b/b.d.ts'),
            fixture.path('packages/b/other.d.ts'),
          ]);
          return receipt.authority.adapter;
        };
        expect(await prepare()).toBe('typescript-reference-map-v1');
        await writeText(
          fixture.path('packages/a/a.ts'),
          `${first}export type Other = import("../b/other").Other;`,
        );
        expect(await prepare()).toBe('typescript-declaration-candidate-v1');
      },
    );
  });

  it.each(['configured', 'directive'] as const)(
    'preserves loaded declaration keys and nested requests for %s types',
    async (channel) => {
      await withFixture(
        {
          'a/tsconfig.json': filesConfig(['index.ts'], {
            ...STANDARD_COMPILER_OPTIONS,
            lib: ['es5'],
            types: channel === 'configured' ? ['../b'] : [],
          }),
          'a/index.ts': `${channel === 'directive' ? '/// <reference types="../b" />\n' : ''}export const value: SharedValue = { n: 1 };`,
          'b/tsconfig.json': filesConfig(['index.d.ts', 'part.d.ts'], {
            ...STANDARD_COMPILER_OPTIONS,
            lib: ['es5'],
          }),
          'b/index.d.ts':
            'import type { Value } from "./part"; declare global { type SharedValue = Value; }',
          'b/part.d.ts': 'export interface Value { n: number }',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            tsc: { include: ['a/tsconfig.json', 'b/tsconfig.json'] },
          };

          const graph = await fixture.prepare();
          expect(graph.dependencyEdges).toEqual([
            expect.objectContaining({
              fromConfigPath: fixture.path('a/tsconfig.json'),
              toConfigPath: fixture.path('b/tsconfig.json'),
            }),
          ]);
          const receipt =
            graph.dependencyAnalysis!.declarationValidation!.receipts.find(
              (item) => item.sourceConfig === fixture.path('a/tsconfig.json'),
            )!;
          expect(receipt.mappings).toContainEqual(
            expect.objectContaining({
              file: fixture.path('b/index.d.ts'),
              loaded: true,
            }),
          );
          expect(receipt.requests).toContainEqual(
            expect.objectContaining({
              file: fixture.path('b/index.d.ts'),
              specifier: './part',
              target: fixture.path('b/part.d.ts'),
            }),
          );
          await runCheckerBuild(
            fixture.rootDir,
            graph.checkerEntries.get('tsc')!,
          );
        },
      );
    },
  );

  it.each(['skipLibCheck', 'noCheck', 'skipDefaultLibCheck'] as const)(
    'admits an external declaration context that configures %s',
    async (option) => {
      const files = declarationPolicyFiles(
        option === 'skipDefaultLibCheck'
          ? '/// <reference no-default-lib="true"/>\nexport interface Value { ok: true }\n'
          : undefined,
      );
      const b = JSON.parse(files['packages/b/tsconfig.json']!);
      b.compilerOptions[option] = true;
      files['packages/b/tsconfig.json'] = json(b);
      await withFixture(files, async (fixture) => {
        const graph = await fixture.prepare();
        expect(graph.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        expect(edgePairs(graph)).toEqual([
          [
            fixture.path('packages/a/tsconfig.json'),
            fixture.path('packages/b/tsconfig.json'),
          ],
        ]);
        expect(graph.dependencyAnalysis?.declarationContexts).toContainEqual(
          expect.objectContaining({
            consumerConfig: fixture.path('packages/a/tsconfig.json'),
            selection: {
              state: 'selected',
              config: fixture.path('packages/b/tsconfig.json'),
              basis: 'unique-coverage',
            },
          }),
        );
        const generatedB = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/b/tsconfig.json'))!;
        const parsedB = ts.getParsedCommandLineOfConfigFile(
          generatedB,
          {},
          {
            ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
              throw new Error(
                ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
              );
            },
          },
        );
        expect(parsedB?.options[option]).toBe(true);
        await runCheckerBuild(
          fixture.rootDir,
          graph.checkerEntries.get('tsc')!,
        );
      });
    },
  );
  it.each(['mts', 'cts'] as const)(
    'qualifies a .d.%s declaration input',
    async (extension) => {
      const files = declarationPolicyFiles();
      files[`packages/b/b.d.${extension}`] = files['packages/b/b.d.ts']!;
      delete files['packages/b/b.d.ts'];
      files['packages/a/a.ts'] =
        `import type { Value } from "../b/b.${extension === 'mts' ? 'mjs' : 'cjs'}"; export type Result = Value;`;
      const b = JSON.parse(files['packages/b/tsconfig.json']!);
      b.files = [`b.d.${extension}`];
      files['packages/b/tsconfig.json'] = json(b);
      await withFixture(files, async (fixture) => {
        const graph = await fixture.prepare();
        expect(graph.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        expect(graph.dependencyEdges).toHaveLength(1);
      });
    },
  );
  it('rejects policy reference cycles before materialization', async () => {
    const files = declarationPolicyFiles(
      'import "../a/local"; export interface Value {}',
    );
    const a = JSON.parse(files['packages/a/tsconfig.json']!);
    a.files.push('local.d.ts');
    files['packages/a/tsconfig.json'] = json(a);
    files['packages/a/local.d.ts'] = 'export interface Local {}';
    await withFixture(files, async (fixture) => {
      await expect(fixture.prepare()).rejects.toThrow('reference cycle');
      expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
    });
  });
});

describe('declaration consumption responsibilities', () => {
  it.each(['skipLibCheck', 'noCheck'] as const)(
    'preserves %s checking policy across local and external selection while retaining mapping protection',
    async (option) => {
      const files = declarationPolicyFiles();
      delete files['packages/a/package.json'];
      const a = JSON.parse(files['packages/a/tsconfig.json']!);
      a.compilerOptions[option] = true;
      a.files.push('local.d.ts');
      files['packages/a/tsconfig.json'] = json(a);
      files['packages/a/local.d.ts'] = files['packages/b/b.d.ts']!;
      files['packages/a/a.ts'] =
        'import type { Value } from "./local"; export type Result = Value;';
      await withFixture(files, async (fixture) => {
        const graph = await fixture.prepare();
        expect(graph.dependencyEdges).toEqual([]);
        expect(graph.dependencyAnalysis?.declarationContexts).toContainEqual(
          expect.objectContaining({
            selection: {
              state: 'local',
              config: fixture.path('packages/a/tsconfig.json'),
            },
          }),
        );
        await writeText(
          fixture.path('packages/b/b.d.ts'),
          'export type { Value } from "../a/local";',
        );
        const external = await fixture.prepare();
        expect(external.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        expect(
          external.dependencyEdges.map((edge) => [
            edge.fromConfigPath,
            edge.toConfigPath,
          ]),
        ).toEqual([
          [
            fixture.path('packages/b/tsconfig.json'),
            fixture.path('packages/a/tsconfig.json'),
          ],
        ]);
        expect(external.dependencyAnalysis?.declarationContexts).toContainEqual(
          expect.objectContaining({
            consumerConfig: fixture.path('packages/b/tsconfig.json'),
            selection: {
              state: 'selected',
              config: fixture.path('packages/a/tsconfig.json'),
              basis: 'unique-coverage',
            },
          }),
        );
        await writeText(
          fixture.path('packages/a2/tsconfig.json'),
          filesConfig(['../a/local.d.ts'], { types: [], [option]: true }),
        );
        const b = JSON.parse(files['packages/b/tsconfig.json']!);
        b.liminaOptions = {
          declarationContexts: [
            { file: '../a/local.d.ts', config: '../a/tsconfig.json' },
          ],
          implicitRefs: [
            {
              path: '../a2/tsconfig.json',
              reason: 'Competing declaration mapping',
            },
          ],
        };
        await writeText(fixture.path('packages/b/tsconfig.json'), json(b));
        const ordered = await fixture.prepare();
        expect(ordered.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
      });
    },
  );

  it.each([false, true])(
    'compares upstream private declaration requests only when loaded (consumed=%s)',
    async (consumed) => {
      const files = declarationPolicyFiles();
      const b = JSON.parse(files['packages/b/tsconfig.json']!);
      b.files = ['b.ts', 'private.d.ts', 'part.d.ts'];
      files['packages/b/tsconfig.json'] = json(b);
      delete files['packages/b/b.d.ts'];
      files['packages/b/b.ts'] =
        'import type { Private } from "./private"; const hidden: Private = {value:"x"}; export const value = 1;';
      files['packages/b/private.d.ts'] =
        'import type { Part } from "./part"; export type Private = Part;';
      files['packages/b/part.d.ts'] = 'export interface Part { value: string }';
      files['packages/a/a.ts'] =
        `import { value } from "../b/b"; export const result = value;${
          consumed
            ? 'import type { Private } from "../b/private"; export type Result = Private;'
            : ''
        }`;
      await withFixture(files, async (fixture) => {
        const graph = await fixture.prepare();
        const generated = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/a/tsconfig.json'))!;
        const receipt =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (candidate) => candidate.generatedConfig === generated,
          );
        if (consumed)
          expect(receipt?.mappings).toContainEqual(
            expect.objectContaining({
              file: fixture.path('packages/b/private.d.ts'),
              loaded: true,
            }),
          );
        expect(
          receipt?.requests.some(
            (request) =>
              request.file === fixture.path('packages/b/private.d.ts'),
          ) ?? false,
        ).toBe(consumed);
        expect(
          new Set(graph.dependencyEdges.map((edge) => edge.toConfigPath)),
        ).toEqual(new Set([fixture.path('packages/b/tsconfig.json')]));
        await runCheckerBuild(
          fixture.rootDir,
          graph.checkerEntries.get('tsc')!,
        );
        const parsed = ts.getParsedCommandLineOfConfigFile(
          generated,
          {},
          {
            ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
              throw new Error(String(diagnostic.messageText));
            },
          },
        )!;
        const program = ts.createProgram({
          rootNames: parsed.fileNames,
          options: parsed.options,
          projectReferences: parsed.projectReferences,
        });
        expect(
          program.getSourceFile(fixture.path('packages/b/private.d.ts')) !==
            undefined,
        ).toBe(consumed);
        expect(ts.getPreEmitDiagnostics(program)).toEqual([]);
      });
    },
  );

  it.each(['ambient', 'unresolved'] as const)(
    'preserves completed %s request evidence without inventing a redirect',
    async (state) => {
      const files = declarationPolicyFiles(
        `${
          state === 'ambient'
            ? 'declare module "ctx-base" { export interface Base { value: string } }\n'
            : ''
        }declare module "ctx-public" { import type { Base } from "ctx-base"; export type Public = Base; }`,
      );
      files['packages/a/a.ts'] =
        'import "../b/b"; import type { Public } from "ctx-public"; export type Result = Public;';
      await withFixture(files, async (fixture) => {
        const graph = await fixture.prepare();
        const generated = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/a/tsconfig.json'))!;
        const receipt =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (candidate) => candidate.generatedConfig === generated,
          )!;
        const request = receipt.requests.find(
          (item) => item.specifier === 'ctx-base',
        )!;
        expect(request).toMatchObject({ resolutionState: state, target: null });
        expect(request.redirects).toEqual(
          state === 'ambient'
            ? []
            : [
                graph.sourceToDts
                  .get('tsc')!
                  .get(fixture.path('packages/b/tsconfig.json'))!,
              ],
        );
        const parsed = ts.getParsedCommandLineOfConfigFile(
          generated,
          {},
          {
            ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
              throw new Error(String(diagnostic.messageText));
            },
          },
        )!;
        const program = ts.createProgram({
          rootNames: parsed.fileNames,
          options: parsed.options,
          projectReferences: parsed.projectReferences,
        });
        expect(
          ts
            .getPreEmitDiagnostics(program)
            .some((diagnostic) => diagnostic.code === 2307),
        ).toBe(state === 'unresolved');
      });
    },
  );

  it.each(['none', 'root', 'types', 'types-with-owner-import'] as const)(
    'retains only independent declaration inputs under noResolve (%s)',
    async (source) => {
      const files = declarationPolicyFiles();
      const a = JSON.parse(files['packages/a/tsconfig.json']!);
      a.compilerOptions.noResolve = true;
      a.compilerOptions.noUncheckedSideEffectImports = false;
      if (source === 'root') {
        delete files['packages/a/package.json'];
        delete files['packages/b/package.json'];
        a.files.push('../b/b.d.ts');
        a.liminaOptions = {
          declarationContexts: [
            { file: '../b/b.d.ts', config: './tsconfig.json' },
          ],
        };
      }
      if (source.startsWith('types')) a.compilerOptions.types = ['../b/b'];
      files['packages/a/tsconfig.json'] = json(a);
      files['packages/a/a.ts'] = 'import "../b/b"; export const value = 1;';
      if (source === 'types-with-owner-import') {
        const b = JSON.parse(files['packages/b/tsconfig.json']!);
        b.files.push('part.d.ts');
        files['packages/b/tsconfig.json'] = json(b);
        files['packages/b/b.d.ts'] = 'export type { Value } from "./part";';
        files['packages/b/part.d.ts'] =
          'export interface Value { value: string }';
      }
      await withFixture(files, async (fixture) => {
        const graph = await fixture.prepare();
        expect(graph.dependencyEdges).toHaveLength(source === 'none' ? 0 : 1);
        const decisions = graph.dependencyAnalysis!.declarationContexts ?? [];
        const consumer = decisions.filter(
          (decision) =>
            decision.consumerConfig ===
            fixture.path('packages/a/tsconfig.json'),
        );
        if (source === 'none') expect(consumer).toEqual([]);
        else if (source === 'root') {
          expect(consumer).toContainEqual(
            expect.objectContaining({
              kind: 'root-input',
              selection: {
                state: 'local',
                config: fixture.path('packages/a/tsconfig.json'),
              },
            }),
          );
          expect(
            consumer.every((decision) => decision.selection.state === 'local'),
          ).toBe(true);
        } else expect(consumer).toHaveLength(1);
        if (!source.startsWith('types')) return;
        const snapshot = graph
          .dependencyAnalysis!.nativeEvidence!.map(observed)
          .find(({ snapshot }) =>
            snapshot.contexts.some(
              (context) => context.id === consumer[0]!.contextId,
            ),
          )!.snapshot;
        expect(
          consumer[0]!.requestIds.map(
            (id) =>
              snapshot.requests.find((request) => request.id === id)!.channel,
          ),
        ).toEqual(['type-directive']);
        const receipt =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (candidate) =>
              candidate.sourceConfig ===
              fixture.path('packages/a/tsconfig.json'),
          )!;
        expect(receipt.mappings).toContainEqual(
          expect.objectContaining({
            file: fixture.path('packages/b/b.d.ts'),
            loaded: true,
          }),
        );
        if (source === 'types-with-owner-import') {
          expect(receipt.requests).toContainEqual(
            expect.objectContaining({
              specifier: './part',
              resolutionState: 'resolved',
            }),
          );
        }
      });
    },
  );
});

it.each([
  { covered: false, expected: 'a' },
  { covered: true, expected: 'b' },
])(
  'emits the actual nested declaration type when its provider coverage is $covered',
  async ({ covered, expected }) => {
    const files = declarationPolicyFiles('export { get } from "./internal";');
    for (const name of ['a', 'b']) {
      const configPath = `packages/${name}/tsconfig.json`;
      const config = JSON.parse(files[configPath]!);
      config.compilerOptions.lib = ['ES5'];
      config.compilerOptions.paths = {
        model: [`../../node_modules/${name}-model/index.d.ts`],
      };
      if (name === 'b' && covered) config.files.push('internal.d.ts');
      files[configPath] = json(config);
      files[`node_modules/${name}-model/package.json`] = json({
        name: `${name}-model`,
        version: '1.0.0',
        types: 'index.d.ts',
      });
      files[`node_modules/${name}-model/index.d.ts`] =
        `export declare function get(): "${name}";`;
    }
    files['packages/a/a.ts'] =
      'import { get } from "../b/b"; export const answer = get();';
    files['packages/b/internal.d.ts'] = 'export { get } from "model";';

    await withFixture(files, async (fixture) => {
      const graph = await fixture.prepare();
      const consumer = fixture.path('packages/a/tsconfig.json');
      const provider = fixture.path('packages/b/tsconfig.json');
      const declaration = fixture.path('packages/b/b.d.ts');
      expect(graph.dependencyAnalysis?.declarationContexts).toContainEqual(
        expect.objectContaining({
          consumerConfig: consumer,
          file: expect.objectContaining({
            lexicalPath: declaration,
          }),
          selection: expect.objectContaining({
            state: 'selected',
            config: provider,
          }),
        }),
      );
      await runCheckerBuild(fixture.rootDir, graph.checkerEntries.get('tsc')!);
      const output = fixture.path(
        '.limina/dts/checkers/tsc/packages/a/tsconfig.json/a.d.ts',
      );
      expect(await readFile(output, 'utf8')).toBe(
        `export declare const answer: "${expected}";\n`,
      );
    });
  },
);

it('preserves a declaration path reference before and after its provider emits', async () => {
  const files = declarationPolicyFiles();
  const compilerOptions = { composite: true, lib: ['es5'], types: [] };
  files['packages/a/tsconfig.json'] = filesConfig(
    ['a.ts', 'env.d.ts'],
    compilerOptions,
  );
  files['packages/b/tsconfig.json'] = filesConfig(
    ['provider.ts'],
    compilerOptions,
  );
  files['packages/a/a.ts'] = 'export const value: ProviderValue = 1;';
  files['packages/a/env.d.ts'] = '/// <reference path="../b/provider.ts" />';
  files['packages/b/provider.ts'] =
    'declare global { type ProviderValue = 1 } export {};';
  await withFixture(files, async (fixture) => {
    const source = fixture.path('packages/b/provider.ts');

    for (const isBuilt of [false, true]) {
      const graph = await fixture.prepare();
      const receipt =
        graph.dependencyAnalysis!.declarationValidation!.receipts.find(
          (item) =>
            item.sourceConfig === fixture.path('packages/a/tsconfig.json'),
        )!;
      const provider = graph.sourceToDts
        .get('tsc')!
        .get(fixture.path('packages/b/tsconfig.json'))!;
      const mapping = receipt.referenceMappings.find(
        (item) => item.file === source,
      )!;
      expect(mapping).toMatchObject({
        referenceConfig: provider,
        qualified: true,
      });
      expect(mapping.declarationOutput).toEqual(expect.any(String));
      expect(receipt.requests).toContainEqual(
        expect.objectContaining({
          file: fixture.path('packages/a/env.d.ts'),
          channel: 'path-directive',
          referencedPathInput: source,
          redirects: [provider],
          resolutionState: isBuilt ? 'resolved' : 'unresolved',
          target: isBuilt ? mapping.declarationOutput : null,
        }),
      );
      if (!isBuilt)
        await execFileAsync(process.execPath, [
          requireFromTest.resolve('typescript/bin/tsc'),
          '-b',
          graph.checkerEntries.get('tsc')!,
          '--force',
        ]);
    }
  });
});

it('keeps shared root authority undecided despite implicitRefs and skipLibCheck', async () => {
  const files = declarationPolicyFiles();
  delete files['packages/a/package.json'];
  delete files['packages/b/package.json'];
  const a = JSON.parse(files['packages/a/tsconfig.json']!);
  a.files.push('local.d.ts');
  a.compilerOptions.skipLibCheck = true;
  a.liminaOptions = {
    implicitRefs: [
      { path: '../b/tsconfig.json', reason: 'Required build ordering' },
    ],
  };
  const b = JSON.parse(files['packages/b/tsconfig.json']!);
  b.files = ['../a/local.d.ts'];
  files['packages/a/tsconfig.json'] = json(a);
  files['packages/b/tsconfig.json'] = json(b);
  files['packages/a/local.d.ts'] = files['packages/b/b.d.ts']!;
  files['packages/a/a.ts'] =
    'import type { Value } from "./local"; export type Result = Value;';
  await withFixture(files, async (fixture) => {
    await expect(fixture.prepare()).rejects.toThrow(
      'Choose a declaration context',
    );
  });
});

describe('compiler requests and final reference admission', () => {
  it.each([
    { framework: 'astro', noResolve: false },
    { framework: 'astro', noResolve: true },
    { framework: 'svelte', noResolve: false },
    { framework: 'svelte', noResolve: true },
  ] as const)(
    'qualifies generated $framework compiler inputs with noResolve=$noResolve',
    async ({ framework, noResolve }) => {
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
        skipLibCheck: true,
      };
      const specifier = framework === 'astro' ? 'astro/jsx-runtime' : 'tslib';
      await withFixture(
        {
          'packages/a/tsconfig.json': filesConfig([`App.${framework}`], {
            ...compilerOptions,
            noResolve,
            importHelpers: framework === 'svelte',
            paths: { [specifier]: ['../b/runtime.ts'] },
          }),
          [`packages/a/App.${framework}`]:
            framework === 'astro'
              ? '---\nexport const n = 1;\n---\n<p>{n}</p>'
              : '<script lang="ts">export const n = 1;</script><p>{n}</p>',
          'packages/b/tsconfig.json': filesConfig(
            ['runtime.ts'],
            compilerOptions,
          ),
          'packages/b/runtime.ts': 'export const n = 1;',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            [framework === 'astro' ? 'astro' : 'svelte-check']: {
              include: ['packages/a/tsconfig.json'],
            },
            tsc: { include: ['packages/b/tsconfig.json'] },
          };

          const graph = await fixture.prepare();
          const edges = graph.dependencyEdges.filter(
            (edge) =>
              edge.fromConfigPath ===
                fixture.path('packages/a/tsconfig.json') &&
              edge.toConfigPath === fixture.path('packages/b/tsconfig.json'),
          );
          expect(edges).toHaveLength(noResolve ? 0 : 1);
          if (!noResolve)
            expect(edges[0]).toMatchObject({
              kind: 'framework-schedule',
              importedSpecifier: specifier,
            });
        },
      );
    },
  );

  it.each([
    { name: 'SFC-only JSX request', jsx: true, references: 1 },
    { name: 'SFC-only helper request', jsx: false, references: 1 },
    {
      name: 'SFC-only JSX noResolve',
      jsx: true,
      noResolve: true,
      references: 0,
    },
    {
      name: 'SFC-only helper noResolve',
      jsx: false,
      noResolve: true,
      references: 0,
    },
  ])('preserves $name', async (scenario) => {
    const compilerOptions = compositeOptions;
    await withFixture(
      {
        'packages/a/tsconfig.json': filesConfig(['App.vue'], {
          ...compilerOptions,
          noResolve: scenario.noResolve,
          ...(scenario.jsx
            ? { jsx: 'react-jsx', jsxImportSource: '../b' }
            : { importHelpers: true, paths: { tslib: ['../b/helper.ts'] } }),
        }),
        'packages/a/App.vue': scenario.jsx
          ? '<script lang="tsx">export const view = <div />;</script>'
          : '<script lang="ts">export const value = 1;</script>',
        'packages/b/tsconfig.json': filesConfig(
          [scenario.jsx ? 'jsx-runtime.ts' : 'helper.ts'],
          compilerOptions,
        ),
        [`packages/b/${scenario.jsx ? 'jsx-runtime.ts' : 'helper.ts'}`]:
          scenario.jsx
            ? 'export namespace JSX { export interface Element {} export interface IntrinsicElements { div: {} } } export const jsx = () => ({}); export const jsxs = jsx;'
            : 'export const helper = 1;',
      },
      async (fixture) => {
        fixture.config.regions!.checkers = {
          'vue-tsc': { include: ['packages/*/tsconfig.json'] },
        };

        const graph = await fixture.prepare();
        const generated = graph.sourceToDts
          .get('vue-tsc')!
          .get(fixture.path('packages/a/tsconfig.json'))!;
        expect(
          JSON.parse(await readFile(generated, 'utf8')).references,
        ).toHaveLength(scenario.references);
      },
    );
  });

  it.each([
    { language: 'js', allowJs: false, references: 0 },
    { language: 'js', allowJs: true, references: 1 },
    { language: 'ts', allowJs: false, references: 1 },
  ])(
    'qualifies $language service input with allowJs=$allowJs',
    async (scenario) => {
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
        noImplicitAny: false,
      };
      await withFixture(
        {
          'packages/a/tsconfig.json': filesConfig(['a.ts'], {
            ...compilerOptions,
            allowJs: scenario.allowJs,
          }),
          'packages/a/a.ts':
            'import B from "../b/B.vue"; export const component = B;',
          'packages/b/tsconfig.json': filesConfig(['B.vue'], {
            ...compilerOptions,
            allowJs: scenario.language === 'js',
          }),
          'packages/b/B.vue': `<script lang="${scenario.language}">export const b = 1;</script>`,
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            'vue-tsc': { include: ['packages/*/tsconfig.json'] },
          };

          const graph = await fixture.prepare();
          const generated = graph.sourceToDts
            .get('vue-tsc')!
            .get(fixture.path('packages/a/tsconfig.json'))!;
          expect(
            JSON.parse(await readFile(generated, 'utf8')).references,
          ).toHaveLength(scenario.references);
        },
      );
    },
  );

  it.each([false, true])(
    'does not turn an augmentation into declaration consumption (skipLibCheck=%s)',
    async (skipLibraryCheck) => {
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
        skipLibCheck: skipLibraryCheck,
      };
      await withFixture(
        {
          'packages/a/tsconfig.json': filesConfig(
            ['a.ts', 'env.d.ts'],
            compilerOptions,
          ),
          'packages/a/a.ts': 'export interface A { value?: number }',
          'packages/a/env.d.ts':
            'export {}; declare module "../b/b" { interface Added {} }',
          'packages/b/tsconfig.json': filesConfig(['b.d.ts'], {
            ...compilerOptions,
            skipLibCheck: false,
          }),
          'packages/b/b.d.ts': 'export interface B {}',
        },
        async (fixture) => {
          const graph = await fixture.prepare();
          const generated = graph.sourceToDts
            .get('tsc')!
            .get(fixture.path('packages/a/tsconfig.json'))!;
          expect(
            JSON.parse(await readFile(generated, 'utf8')).references,
          ).toEqual([]);
        },
      );
    },
  );

  it.each([
    {
      name: 'TS runtime require',
      extension: 'ts',
      source: 'require("../b/b");',
      references: 0,
    },
    {
      name: 'TS dynamic import does not qualify require',
      extension: 'ts',
      source: 'require("../b/b"); void import("./local");',
      references: 0,
    },
    {
      name: 'JS require',
      extension: 'js',
      source: 'require("../b/b");',
      references: 1,
    },
    {
      name: 'JS shadowed require',
      extension: 'js',
      source:
        '/** @param {(id: string) => unknown} require */\nfunction f(require) { require("../b/b"); }',
      references: 1,
    },
    {
      name: 'import equals',
      extension: 'ts',
      source: 'import b = require("../b/b"); void b;',
      references: 1,
      module: 'Preserve',
    },
    {
      name: 'path directive',
      extension: 'ts',
      source: '/// <reference path="../b/b.ts" />',
      references: 1,
    },
    {
      name: 'noResolve path directive',
      extension: 'ts',
      source: '/// <reference path="../b/b.ts" />',
      references: 0,
      noResolve: true,
    },
    {
      name: 'TS SFC require',
      extension: 'vue',
      language: 'ts',
      source: 'require("../b/b.vue");',
      references: 0,
    },
    {
      name: 'JS SFC require',
      extension: 'vue',
      language: 'js',
      source: 'require("../b/b.vue");',
      references: 1,
    },
    {
      name: 'SFC import',
      extension: 'vue',
      language: 'ts',
      source: 'import B from "../b/b.vue";',
      references: 1,
    },
    {
      name: 'implicit JSX runtime',
      extension: 'tsx',
      source: 'export const view = <div />;',
      jsx: 'react-jsx',
      references: 1,
    },
    {
      name: 'JSON resource outside compiler roots',
      extension: 'ts',
      source: 'import value from "../../metadata.json"; void value;',
      references: 0,
      resolveJsonModule: true,
    },
    {
      name: 'SFC JSON resource outside compiler roots',
      extension: 'vue',
      language: 'ts',
      source: 'import value from "../../metadata.json"; void value;',
      references: 0,
      resolveJsonModule: true,
    },
    {
      name: 'static import',
      extension: 'ts',
      source: 'import "../b/b";',
      references: 1,
    },
    {
      name: 'noResolve input absence',
      extension: 'ts',
      source: 'import "../b/b";',
      references: 0,
      noResolve: true,
    },
  ])('uses Vue compiler obligations for $name', async (scenario) => {
    const files: Record<string, string> = { 'metadata.json': '{"value":1}' };
    for (const name of ['a', 'b']) {
      files[`packages/${name}/tsconfig.json`] = json({
        compilerOptions: {
          composite: true,
          module: scenario.module ?? 'ESNext',
          moduleResolution: 'Bundler',
          target: 'ES2022',
          jsx: scenario.jsx,
          jsxImportSource: scenario.jsx === undefined ? undefined : '../b',
          types: [],
          allowJs: scenario.extension === 'js' || scenario.language === 'js',
          noResolve: scenario.noResolve,
          resolveJsonModule: scenario.resolveJsonModule,
        },
        include: ['*'],
      });
      const code = `${name === 'a' ? scenario.source : ''}\nexport const ${name} = 1;`;
      files[`packages/${name}/${name}.${scenario.extension}`] =
        scenario.extension === 'vue'
          ? `<script lang="${scenario.language}">${code}</script><template><div /></template>`
          : code;
      files[`packages/${name}/env.d.ts`] =
        'declare function require(id: string): unknown;';
      files[`packages/${name}/local.ts`] = 'export const local = 1;';
    }
    if (scenario.jsx !== undefined)
      files['packages/b/jsx-runtime.ts'] =
        'export namespace JSX { export interface IntrinsicElements { div: {} } } export const jsx = () => null; export const jsxs = jsx;';
    await withFixture(files, async (fixture) => {
      fixture.config.regions!.checkers = {
        'vue-tsc': { include: ['packages/*/tsconfig.json'] },
      };

      const graph = await fixture.prepare();
      expect(
        new Set(
          graph.dependencyEdges.map((edge) =>
            JSON.stringify([edge.fromConfigPath, edge.toConfigPath]),
          ),
        ).size,
      ).toBe(scenario.references);
      const generated = graph.sourceToDts
        .get('vue-tsc')!
        .get(fixture.path('packages/a/tsconfig.json'))!;
      expect(
        JSON.parse(await readFile(generated, 'utf8')).references,
      ).toHaveLength(scenario.references);
    });
  });

  it.each(['static', 'implicit'] as const)(
    'rejects a final %s reference cycle before materialization',
    async (kind) => {
      const files: Record<string, string> = {};
      for (const name of ['a', 'b']) {
        const other = name === 'a' ? 'b' : 'a';
        files[`packages/${name}/tsconfig.json`] = json({
          compilerOptions: {
            composite: true,
            module: 'ESNext',
            moduleResolution: 'Bundler',
            target: 'ES2022',
            types: [],
          },
          include: ['*.ts'],
          ...(kind === 'implicit' && {
            liminaOptions: {
              implicitRefs: [
                {
                  path: `../${other}/tsconfig.json`,
                  reason: 'Fixture explicit relationship',
                },
              ],
            },
          }),
        });
        files[`packages/${name}/${name}.ts`] =
          `${kind === 'static' ? `import "../${other}/${other}";` : ''} export const ${name} = 1;`;
      }
      await withFixture(files, async (fixture) => {
        await expect(fixture.prepare()).rejects.toMatchObject({
          issues: expect.arrayContaining([
            expect.objectContaining({
              checkerName: 'tsc',
              code: 'LIMINA_GRAPH_REFERENCE_CYCLE',
              filePath:
                '.limina/tsconfig/checkers/tsc/projects/packages/a/tsconfig.dts.json',
              reason: 'TypeScript project references must be acyclic.',
            }),
          ]),
        });
        expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
      });
    },
  );
});

describe('checker-neutral declaration governance', () => {
  // Keep real Vue and local declaration diagnostics in both source and generated builds.
  const declarationBuildOptions = {
    ...compositeOptions,
    skipDefaultLibCheck: true,
  };

  it.each(
    ['tsc', 'vue-tsc'].flatMap((checker) =>
      [false, true].map((differs) => ({ checker, differs })),
    ),
  )(
    'uses the selected provider for nested declaration requests ($checker, differs=$differs)',
    async ({ checker, differs }) => {
      const compilerOptions = declarationBuildOptions;
      const aConfig = {
        compilerOptions,
        files: [checker === 'tsc' ? 'main.ts' : 'App.vue'],
        liminaOptions: {
          declarationContexts: [
            { file: '../shared/api.d.ts', config: '../d/tsconfig.json' },
          ],
        },
      };
      await withFixture(
        {
          'packages/a/tsconfig.json': json({
            ...aConfig,
            references: [{ path: '../b' }, { path: '../d' }],
          }),
          'packages/a/main.ts':
            'import type { Nested } from "../b/entry"; import type { Api } from "../shared/api"; let nested: Nested; let api: Api;',
          'packages/a/App.vue':
            '<script setup lang="ts">import type { Nested } from "../b/entry"; import type { Api } from "../shared/api"; let nested: Nested; let api: Api;</script>',
          'packages/b/tsconfig.json': filesConfig(
            ['entry.d.ts', '../shared/api.d.ts'],
            {
              ...compilerOptions,
              paths: { dep: ['../values/left.d.ts'] },
            },
          ),
          'packages/d/tsconfig.json': filesConfig(['../shared/api.d.ts'], {
            ...compilerOptions,
            paths: { dep: [`../values/${differs ? 'right' : 'left'}.d.ts`] },
          }),
          'packages/b/entry.d.ts':
            'export type { Api as Nested } from "../shared/api";',
          'packages/shared/api.d.ts':
            'import type { Model } from "dep"; export type Api = Model;',
          'packages/values/left.d.ts':
            'export interface Model { value: number }',
          'packages/values/right.d.ts':
            'export interface Model { value: number }',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            [checker]: { include: ['packages/*/tsconfig.json'] },
          };

          // Different Compiler keys must remain distinct even for one inode.
          await rm(fixture.path('packages/values/right.d.ts'));
          await link(
            fixture.path('packages/values/left.d.ts'),
            fixture.path('packages/values/right.d.ts'),
          );
          const a = fixture.path('packages/a/tsconfig.json');
          const bin = requireFromTest.resolve(
            checker === 'tsc' ? 'typescript/bin/tsc' : 'vue-tsc/bin/vue-tsc.js',
          );
          // Both spellings typecheck. The generated consumer must still retain
          // the actual selected provider's lexical target.
          await runCheckerBuild(fixture.rootDir, a, bin);
          await writeText(a, json(aConfig));
          const preparation = fixture.prepare();
          const graph = await preparation;
          expect(graph.dependencyAnalysis!.declarationValidation!.state).toBe(
            'admitted',
          );
          const receipt =
            graph.dependencyAnalysis!.declarationValidation!.receipts.find(
              (candidate) => candidate.sourceConfig === a,
            )!;
          expect(receipt.mappings).toContainEqual(
            expect.objectContaining({
              file: fixture.path('packages/shared/api.d.ts'),
              sourceConfig: fixture.path('packages/d/tsconfig.json'),
              loaded: true,
            }),
          );
          expect(receipt.requests).toContainEqual(
            expect.objectContaining({
              file: fixture.path('packages/shared/api.d.ts'),
              specifier: 'dep',
              target: fixture.path(
                `packages/values/${differs ? 'right' : 'left'}.d.ts`,
              ),
            }),
          );
          await runCheckerBuild(
            fixture.rootDir,
            graph.sourceToDts.get(checker)!.get(a)!,
            bin,
          );
        },
      );
    },
  );
  it.each([
    'unused',
    'private-consumption',
    'local-root',
    'selected',
    'conflicting',
  ] as const)(
    'requires a shared root context and validates the actual Vue mapping (%s)',
    async (variant) => {
      const compilerOptions = declarationBuildOptions;
      const isSelected = variant === 'selected' || variant === 'conflicting';
      await withFixture(
        {
          'packages/a/tsconfig.json': json({
            compilerOptions,
            files:
              variant === 'local-root'
                ? ['App.vue', 'local.d.ts']
                : ['App.vue'],
            ...(isSelected && {
              liminaOptions: {
                declarationContexts: [
                  {
                    file: '../shared/api.d.ts',
                    config:
                      variant === 'selected'
                        ? '../d/tsconfig.json'
                        : '../b/tsconfig.json',
                  },
                ],
              },
            }),
          }),
          'packages/a/App.vue': `<script setup lang="ts">import { b } from "../b/model"; import { d } from "../d/model"; ${isSelected ? 'import type { Api } from "../shared/api"; let api: Api;' : ''} ${variant === 'conflicting' ? 'import type { Side } from "../d/side"; let side: Side;' : ''} let value = b + d;</script>`,
          'packages/a/local.d.ts': 'export interface Local {}',
          'packages/b/tsconfig.json': filesConfig(
            ['model.ts', '../shared/api.d.ts'],
            compilerOptions,
          ),
          'packages/d/tsconfig.json': filesConfig(
            [
              'model.ts',
              '../shared/api.d.ts',
              ...(variant === 'conflicting' ? ['side.d.ts'] : []),
            ],
            compilerOptions,
          ),
          'packages/d/side.d.ts': 'export interface Side {}',
          'packages/b/model.ts': `${variant === 'private-consumption' ? 'import type { Api } from "../shared/api";' : ''} export const b = 1;`,
          'packages/d/model.ts': `${variant === 'private-consumption' ? 'import type { Api } from "../shared/api";' : ''} export const d = 2;`,
          'packages/shared/api.d.ts': 'export interface Api { value: number }',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            'vue-tsc': { include: ['packages/*/tsconfig.json'] },
          };

          const preparation = fixture.prepare();
          if (!isSelected) {
            await expect(preparation).rejects.toThrow(
              'Choose a declaration context',
            );
            return;
          }
          if (variant === 'conflicting') {
            await expect(preparation).rejects.toThrow(
              'Declaration context mismatch',
            );
            return;
          }
          const graph = await preparation;
          const a = fixture.path('packages/a/tsconfig.json');
          expect(
            [
              ...new Set(
                graph.dependencyEdges
                  .filter((edge) => edge.fromConfigPath === a)
                  .map((edge) => edge.toConfigPath),
              ),
            ].sort(compareCodeUnits),
          ).toEqual([
            fixture.path('packages/b/tsconfig.json'),
            fixture.path('packages/d/tsconfig.json'),
          ]);
          expect(graph.dependencyAnalysis!.declarationValidation!.state).toBe(
            'admitted',
          );
          const choices = graph.dependencyAnalysis!.declarationContexts!.filter(
            (decision) => decision.consumerConfig === a,
          );
          expect(
            choices.filter((decision) => decision.kind === 'consumption'),
          ).toHaveLength(isSelected ? 1 : 0);
          if (isSelected) {
            const receipt =
              graph.dependencyAnalysis!.declarationValidation!.receipts.find(
                (entry) => entry.sourceConfig === a,
              )!;
            expect(receipt.mappings).toContainEqual(
              expect.objectContaining({
                file: fixture.path('packages/shared/api.d.ts'),
                sourceConfig: fixture.path('packages/d/tsconfig.json'),
                loaded: true,
              }),
            );
          }
          await runCheckerBuild(
            fixture.rootDir,
            graph.sourceToDts.get('vue-tsc')!.get(a)!,
            requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
          );
        },
      );
    },
  );
  it.each([
    { kind: 'path', noResolve: false },
    { kind: 'path', noResolve: true },
    { kind: 'types', noResolve: false },
    { kind: 'types', noResolve: true },
  ])(
    'distinguishes suppressed declaration $kind directives with noResolve=$noResolve',
    async ({ kind, noResolve }) => {
      const targetName = kind === 'path' ? 'model.ts' : 'model.d.ts';
      const specifier = `../c/${targetName}`;
      const channel = kind === 'path' ? 'path-directive' : 'type-directive';
      const compilerOptions = declarationBuildOptions;
      const fixture = await createFixture({
        'packages/b/tsconfig.json': filesConfig(['api.d.ts'], {
          ...compilerOptions,
          noResolve,
        }),
        'packages/b/api.d.ts': `/// <reference ${kind}="${specifier}"/>\nexport interface Api {}`,
        'packages/c/tsconfig.json': filesConfig([targetName], compilerOptions),
        [`packages/c/${targetName}`]: 'export interface Model {}',
      });
      fixture.config.regions!.checkers = {
        'vue-tsc': { include: ['packages/*/tsconfig.json'] },
      };
      const manager = new VueSemanticContextManager();
      try {
        const graph = await fixture.prepare();
        const source = fixture.path('packages/b/tsconfig.json');
        const context = manager.acquire(
          graph.governedSources.get('vue-tsc')!.get(source)!.context
            .vueSemanticIdentity!,
        );
        const candidate =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (receipt) => receipt.sourceConfig === source,
          )!;
        const sourceTarget = fixture.path(`packages/c/${targetName}`);
        const sourceRequests = collectVueRequestInventory(context).requests;
        const sourceState = noResolve ? 'suppressed' : 'resolved';
        expect(
          sourceRequests.filter((request) => request.channel === channel),
        ).toEqual([
          expect.objectContaining({
            specifier,
            resolutionState: sourceState,
            target: noResolve ? null : sourceTarget,
          }),
        ]);
        const hasRedirectedPath = !noResolve && kind === 'path';
        expect(
          candidate.requests.filter((request) => request.channel === channel),
        ).toEqual([
          expect.objectContaining({
            specifier,
            resolutionState: hasRedirectedPath ? 'unresolved' : sourceState,
            target: noResolve || hasRedirectedPath ? null : sourceTarget,
            ...(hasRedirectedPath && {
              referencedPathInput: sourceTarget,
              inputEffect: 'implementation-reference',
            }),
          }),
        ]);
        const bin = requireFromTest.resolve('vue-tsc/bin/vue-tsc.js');
        const listed = await execFileAsync(
          process.execPath,
          [bin, '-p', source, '--listFilesOnly', '--pretty', 'false'],
          { cwd: fixture.rootDir },
        );
        expect(
          listed.stdout
            .trim()
            .split(/\r?\n/)
            .map(toPortablePath)
            .includes(fixture.path(`packages/c/${targetName}`)),
        ).toBe(!noResolve);
        const target = graph.sourceToDts.get('vue-tsc')!.get(source)!;
        await runCheckerBuild(fixture.rootDir, target, bin);
      } finally {
        manager.dispose();
        await fixture.cleanup();
      }
    },
  );
  it('keeps custom-plugin declaration delegation unavailable after a successful Vue checker control', async () => {
    const compilerOptions = bundlerOptions;
    await withFixture(
      {
        'packages/a/tsconfig.json': filesConfig(['App.vue'], compilerOptions),
        'packages/a/App.vue':
          '<script setup lang="ts">import type { Model } from "../b/api"; let value: Model;</script>',
        'packages/b/tsconfig.json': json({
          compilerOptions,
          files: ['api.d.ts'],
          vueCompilerOptions: { plugins: ['./plugin.cjs'] },
        }),
        'packages/b/plugin.cjs': 'module.exports = () => ({version: 2.2});',
        'packages/b/api.d.ts': 'export interface Model { value: number }',
      },
      async (fixture) => {
        fixture.config.regions!.checkers = {
          'vue-tsc': { include: ['packages/*/tsconfig.json'] },
        };

        await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
            '-p',
            fixture.path('packages/b/tsconfig.json'),
            '--noEmit',
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
        await expect(fixture.prepare()).rejects.toThrow(
          'custom plugins lacks input provenance qualification',
        );
      },
    );
  });
  it.each([
    'typescript',
    'vue',
    'retained',
    'path',
    'automatic',
    'environment',
    'augmentation',
  ])(
    'delegates %s declaration requests with an actual Vue build',
    async (kind) => {
      const isButton = kind === 'vue';
      const isAugmentation = kind === 'augmentation';
      const compilerOptions = {
        ...declarationBuildOptions,
        skipLibCheck: false,
      };
      await withFixture(
        {
          'packages/a/tsconfig.json': filesConfig(
            ['App.vue'],
            kind === 'automatic'
              ? { ...compilerOptions, types: ['../b/api'] }
              : compilerOptions,
          ),
          'packages/a/App.vue':
            kind === 'automatic'
              ? '<script setup lang="ts">let value: AuditModel;</script>'
              : '<script setup lang="ts">import type { Model } from "../b/api"; let value: Model;</script>',
          'packages/b/tsconfig.json': filesConfig(
            isButton ? ['api.d.ts', 'Button.vue'] : ['api.d.ts'],
            compilerOptions,
          ),
          'packages/b/api.d.ts': isButton
            ? 'import Button from "./Button.vue"; export type Model = typeof Button;'
            : kind === 'retained'
              ? 'export type { Model } from "./internal";'
              : kind === 'path'
                ? '/// <reference path="../c/model.ts"/>\nexport interface Model {}'
                : kind === 'automatic'
                  ? 'import type { Model } from "../c/model"; declare global { type AuditModel = Model; }'
                  : kind === 'environment'
                    ? '/// <reference types="fixture-type" />\nexport type { Model } from "../c/model";'
                    : isAugmentation
                      ? 'export interface Model { value: number }\ndeclare module "../c/model" { interface Model { augmented?: boolean } }'
                      : 'export type { Model } from "../c/model";',
          'node_modules/@types/fixture-type/package.json': json({
            name: '@types/fixture-type',
            version: '1.0.0',
            types: 'index.d.ts',
            type: 'commonjs',
          }),
          'node_modules/@types/fixture-type/index.d.ts':
            'declare module "fixture-own" { export const value: number; } declare module "node:fixture-own" { export * from "fixture-own"; }',
          'packages/b/internal.d.ts':
            'export type { Model } from "../c/model";',
          'packages/b/Button.vue':
            '<script setup lang="ts">defineProps<{label: string}>();</script>',
          'packages/c/tsconfig.json': filesConfig(
            ['model.ts'],
            compilerOptions,
          ),
          'packages/c/model.ts': 'export interface Model { value: number }',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            'vue-tsc': { include: ['packages/*/tsconfig.json'] },
          };

          const graph = await fixture.prepare();
          const a = fixture.path('packages/a/tsconfig.json');
          const b = fixture.path('packages/b/tsconfig.json');
          const c = fixture.path('packages/c/tsconfig.json');
          expect(
            graph.dependencyEdges
              .filter((edge) => edge.fromConfigPath === a)
              .map((edge) => edge.toConfigPath),
          ).toEqual([b]);
          expect(
            graph.dependencyEdges.some(
              (edge) => edge.fromConfigPath === b && edge.toConfigPath === c,
            ),
          ).toBe(!isButton && !isAugmentation);
          const validation = graph.dependencyAnalysis!.declarationValidation!;
          expect(validation.state).toBe('admitted');
          const target = graph.sourceToDts.get('vue-tsc')!.get(a)!;
          const built = await runCheckerBuild(
            fixture.rootDir,
            target,
            requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
          );
          expect(built.stderr).toBe('');
          const receipt = validation.receipts.find(
            (item) => item.sourceConfig === a,
          )!;
          expect(
            receipt.mappings.some(
              (item) =>
                item.file === fixture.path('packages/b/api.d.ts') &&
                item.sourceConfig === b &&
                item.loaded,
            ),
          ).toBe(true);
          const child =
            kind === 'retained'
              ? 'packages/b/internal.d.ts'
              : 'packages/b/api.d.ts';
          if (isButton) {
            const mapping = receipt.referenceMappings.find(
              (item) => item.file === fixture.path('packages/b/Button.vue'),
            )!;
            expect(mapping.referenceConfig).toBe(
              graph.sourceToDts.get('vue-tsc')!.get(b),
            );
            expect(
              mapping.declarationOutput?.endsWith('/Button.vue.d.ts'),
            ).toBe(true);
            expect(existsSync(mapping.declarationOutput!)).toBe(true);
          } else if (isAugmentation) {
            expect(
              receipt.requests.some(
                (item) =>
                  item.file === fixture.path(child) &&
                  item.channel === 'augmentation' &&
                  item.target === fixture.path('packages/c/model.ts') &&
                  item.inputEffect === 'none' &&
                  item.redirects.includes(
                    graph.sourceToDts.get('vue-tsc')!.get(b)!,
                  ),
              ),
            ).toBe(true);
          } else
            expect(
              receipt.requests.some(
                (item) =>
                  item.file === fixture.path(child) &&
                  (item.referencedPathInput ?? item.target) ===
                    fixture.path('packages/c/model.ts'),
              ),
            ).toBe(true);
        },
      );
    },
  );
  it('rejects an implementation reached through a retained Vue declaration without a reference', async () => {
    const compilerOptions = compositeOptions;
    await withFixture(
      {
        'packages/a/tsconfig.json': filesConfig(['App.vue'], {
          ...compilerOptions,
          paths: { model: ['../d/model.ts'] },
        }),
        'packages/a/App.vue':
          '<script setup lang="ts">import type { Model } from "../b/api"; let value: Model;</script>',
        'packages/b/tsconfig.json': filesConfig(['api.d.ts'], {
          ...compilerOptions,
          paths: { model: ['../c/model.ts'] },
        }),
        'packages/b/api.d.ts': 'export type { Model } from "./internal";',
        'packages/b/internal.d.ts': 'export type { Model } from "model";',
        'packages/c/tsconfig.json': filesConfig(['model.ts'], compilerOptions),
        'packages/c/model.ts': 'export interface Model { fromC: number }',
        'packages/d/tsconfig.json': filesConfig(['model.ts'], compilerOptions),
        'packages/d/model.ts': 'export interface Model { fromD: number }',
      },
      async (fixture) => {
        fixture.config.regions!.checkers = {
          'vue-tsc': { include: ['packages/*/tsconfig.json'] },
        };

        await expect(fixture.prepare()).rejects.toThrow(
          'Unproved necessary compilation relation from declaration consumer',
        );
      },
    );
  });
});

describe('declaration consumer frontier', () => {
  it.each([
    'cold implicitRefs',
    'warm implicitRefs',
    'sibling import',
    'no provider reference',
  ] as const)(
    'admits an uncovered declaration path only with a reachable provider (%s)',
    async (reference) => {
      const compilerOptions = {
        composite: true,
        lib: ['es5'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        target: 'ES2022',
        types: [],
      };
      const isWarm = reference === 'warm implicitRefs';
      const main = `${reference === 'sibling import' ? 'import "../x/other.js";\n' : ''}import { get } from "../b/public.js";\n`;
      const source = `${main}export const result = get();`;
      await withFixture(
        {
          'packages/a/package.json': json({
            name: 'a',
            private: true,
            type: 'module',
          }),
          'packages/a/tsconfig.json': json({
            compilerOptions: {
              ...compilerOptions,
              paths: { route: ['../b/path.d.ts'] },
            },
            files: ['main.ts'],
            ...((reference === 'cold implicitRefs' || isWarm) && {
              liminaOptions: {
                implicitRefs: [
                  {
                    path: '../x/tsconfig.json',
                    reason: 'Require X declarations',
                  },
                ],
              },
            }),
          }),
          'packages/a/main.ts': isWarm
            ? `import "../x/input.js";\n${main}export const seed = get();`
            : source,
          'packages/b/package.json': json({
            name: 'b',
            private: true,
            type: 'module',
          }),
          'packages/b/tsconfig.json': filesConfig(['public.d.ts'], {
            ...compilerOptions,
            paths: { route: ['./leaf.d.ts'] },
          }),
          'packages/b/public.d.ts': 'export { get } from "./middle.js";',
          'packages/b/middle.d.ts': 'export { get } from "route";',
          'packages/b/leaf.d.ts': 'export declare function get(): "leaf";',
          'packages/b/path.d.ts':
            '/// <reference path="../x/input.ts" />\nexport declare function get(): FromX;',
          'packages/x/package.json': json({
            name: 'x',
            private: true,
            type: 'module',
          }),
          'packages/x/tsconfig.json': filesConfig(
            ['input.ts', 'other.ts'],
            compilerOptions,
          ),
          'packages/x/input.ts':
            'declare global { type FromX = "path-provider"; }\nexport {};',
          'packages/x/other.ts': 'export const other = 1;',
        },
        async (fixture) => {
          if (reference === 'no provider reference') {
            const target = fixture.path('packages/x/input.ts');
            const consumer = fixture.path(
              '.limina/tsconfig/checkers/tsc/projects/packages/a/tsconfig.dts.json',
            );
            await expect(fixture.prepare()).rejects.toThrow(
              `Unproved necessary compilation relation from declaration consumer: ${target}; consumer: ${consumer}.`,
            );
            return;
          }
          const consumerOutput = fixture.path(
            '.limina/dts/checkers/tsc/packages/a/tsconfig.json/main.d.ts',
          );
          const buildConsumer = async () => {
            const graph = await fixture.prepare();
            const consumer = graph.sourceToDts
              .get('tsc')!
              .get(fixture.path('packages/a/tsconfig.json'))!;
            await execFileAsync(
              process.execPath,
              [requireFromTest.resolve('typescript/bin/tsc'), '-b', consumer],
              { cwd: fixture.rootDir },
            );
          };
          if (isWarm) {
            await buildConsumer();
            const providerOutput = fixture.path(
              '.limina/dts/checkers/tsc/packages/x/tsconfig.json/input.d.ts',
            );
            expect(await readFile(providerOutput, 'utf8')).toContain(
              'type FromX = "path-provider";',
            );
            expect(await readFile(consumerOutput, 'utf8')).toContain(
              'export declare const seed: "path-provider";',
            );
            await writeText(fixture.path('packages/a/main.ts'), source);
          }
          await buildConsumer();
          expect(await readFile(consumerOutput, 'utf8')).toContain(
            'export declare const result: "path-provider";',
          );
        },
      );
    },
  );

  it('emits different conditional exports from one uncovered declaration in two consumers', async () => {
    const common = {
      module: 'ESNext',
      moduleResolution: 'Bundler',
      target: 'ES2022',
      types: [],
      lib: ['es5'],
    };
    const source =
      'import { get } from "../b/public.mjs"; export const result = get();';
    await withFixture(
      {
        'packages/a/tsconfig.json': filesConfig(['main.mts'], {
          ...common,
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
        }),
        'packages/c/tsconfig.json': filesConfig(['main.mts'], common),
        'packages/b/tsconfig.json': filesConfig(['public.d.mts'], common),
        'packages/b/package.json': json({ name: 'provider', type: 'commonjs' }),
        'packages/b/public.d.mts': 'export { get } from "./helper.js";',
        'packages/b/helper.d.ts': 'export { get } from "conditions";',
        'packages/a/main.mts': source,
        'packages/c/main.mts': source,
        'node_modules/conditions/package.json': json({
          name: 'conditions',
          exports: {
            import: { types: './import.d.mts' },
            require: { types: './require.d.cts' },
          },
        }),
        'node_modules/conditions/import.d.mts':
          'export declare function get(): "imported";',
        'node_modules/conditions/require.d.cts':
          'export declare function get(): "required";',
      },
      async (fixture) => {
        const graph = await fixture.prepare();
        expect(
          ts
            .createSolutionBuilder(
              ts.createSolutionBuilderHost(ts.sys),
              graph.checkerEntries.values().toArray(),
              {},
            )
            .build(),
        ).toBe(0);
        for (const [relative, expected] of [
          ['a', 'required'],
          ['c', 'imported'],
        ] as const) {
          const sourceConfig = fixture.path(
            `packages/${relative}/tsconfig.json`,
          );
          const config = graph.sourceToDts.get('tsc')!.get(sourceConfig)!;
          const parsed = parseProject(fixture.config, config);
          const declaration = ts
            .getOutputFileNames(
              { ...parsed, errors: [] },
              fixture.path(`packages/${relative}/main.mts`),
              !ts.sys.useCaseSensitiveFileNames,
            )
            .find((file) => file.endsWith('.d.mts'))!;
          expect(await readFile(declaration, 'utf8')).toContain(
            `result: "${expected}"`,
          );
        }
      },
    );
  });

  it.each(['module', 'library'] as const)(
    'rejects an unbound implementation reached through a new uncovered %s request with skipLibCheck',
    async (channel) => {
      const common = {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2022',
        types: [],
        lib: ['es5'],
      };
      await withFixture(
        {
          'packages/a/tsconfig.json': filesConfig(['main.ts'], {
            ...common,
            skipLibCheck: true,
            libReplacement: channel === 'library',
            paths: {
              route: [`../b/${channel === 'library' ? 'leaf' : 'next'}.d.ts`],
              terminal: ['../x/input.ts'],
            },
          }),
          'packages/a/main.ts':
            'import { get } from "../b/public"; export const result = get();',
          'packages/b/tsconfig.json': filesConfig(['public.d.ts'], {
            ...common,
            paths: { route: ['../b/leaf.d.ts'] },
          }),
          'packages/b/public.d.ts': 'export { get } from "./middle";',
          'packages/b/middle.d.ts': `${channel === 'library' ? '/// <reference lib="es2020" />\n' : ''}export { get } from "route";`,
          'packages/b/leaf.d.ts': 'export declare function get(): "leaf";',
          ...(channel === 'library'
            ? {
                'node_modules/@typescript/lib-es2020/package.json': json({
                  name: '@typescript/lib-es2020',
                  version: '1.0.0',
                  types: 'index.d.ts',
                }),
                'node_modules/@typescript/lib-es2020/index.d.ts':
                  'export { get } from "terminal";',
              }
            : { 'packages/b/next.d.ts': 'export { get } from "terminal";' }),
          'packages/x/tsconfig.json': filesConfig(['input.ts'], common),
          'packages/x/input.ts':
            'export function get(): "implementation" { return "implementation"; }',
        },
        async (fixture) => {
          await expect(fixture.prepare()).rejects.toThrow(
            'Unproved necessary compilation relation from declaration consumer',
          );
          expect(existsSync(fixture.path('packages/x/input.d.ts'))).toBe(false);
        },
      );
    },
  );
});

it.each(['missing', 'listed', 'declaration', 'noResolve'])(
  'qualifies local type implementation membership: %s',
  async (variant) => {
    const extension = variant === 'declaration' ? 'd.ts' : 'ts';
    await withFixture(
      {
        'package.json': json({
          name: 'root',
          private: true,
          type: 'commonjs',
          types: `./env/env.${extension}`,
        }),
        'src/tsconfig.json': filesConfig(
          ['main.ts', ...(variant === 'listed' ? ['../env/env.ts'] : [])],
          {
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            noEmit: true,
            lib: ['es5'],
            types: [],
            rootDir: '..',
            noResolve: variant === 'noResolve',
          },
        ),
        'src/main.ts': '/// <reference types="../" />\nexport const value=1;',
        [`env/env.${extension}`]: 'export interface Env {}',
      },
      async (fixture) => {
        fixture.config.regions!.checkers = {
          tsc: { include: ['src/tsconfig.json'] },
        };

        if (variant === 'missing') {
          await expect(fixture.prepare()).rejects.toThrow(
            'Unproved necessary compilation relation',
          );
        } else {
          const graph = await fixture.prepare();
          expect(
            ts
              .createSolutionBuilder(
                ts.createSolutionBuilderHost(ts.sys),
                graph.checkerEntries.values().toArray(),
                { force: true },
              )
              .build(),
          ).toBe(0);
        }
      },
    );
  },
);

it.each([
  'divergent',
  'equivalent',
  'no-match',
  'relative',
  'nested-package',
  'exports',
])(
  'preserves host-selected typesVersions branches for tsgo: %s',
  async (variant) => {
    await withFixture(
      {
        'packages/a/package.json': json({ name: 'a', private: true }),
        'packages/a/tsconfig.json': filesConfig(['main.ts'], {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          noEmit: true,
          types: [],
          paths: { shared: ['../shared'] },
        }),
        'packages/a/main.ts': `import {value} from "${variant === 'relative' ? '../shared' : ['nested-package', 'exports'].includes(variant) ? 'versioned/sub' : 'shared'}"; export const result=value;`,
        'packages/shared/package.json': json({
          name: 'shared',
          private: true,
          types: 'v6.ts',
          typesVersions:
            variant === 'no-match'
              ? { '>=6.1': { '*': ['v7.ts'] } }
              : {
                  '>=6.1': {
                    '*': [variant === 'equivalent' ? 'v6.ts' : 'v7.ts'],
                  },
                  '*': { '*': ['v6.ts'] },
                },
        }),
        'packages/shared/tsconfig.json': solutionConfig([
          './tsconfig.v6.json',
          './tsconfig.v7.json',
        ]),
        ...Object.fromEntries(
          ['v6', 'v7'].flatMap((v) => [
            [`packages/shared/${v}.ts`, 'export const value=1;'],
            [
              `packages/shared/tsconfig.${v}.json`,
              filesConfig([`${v}.ts`], {
                module: 'ESNext',
                moduleResolution: 'Bundler',
                noEmit: true,
                types: [],
              }),
            ],
          ]),
        ),
      },
      async (fixture) => {
        if (['nested-package', 'exports'].includes(variant)) {
          await writeText(
            fixture.path('node_modules/versioned/package.json'),
            json({
              name: 'versioned',
              typesVersions: { '*': { '*': ['same.d.ts'] } },
              ...(variant === 'exports' && {
                exports: { './sub': './stable.d.ts' },
              }),
            }),
          );
          await writeText(
            fixture.path('node_modules/versioned/stable.d.ts'),
            'export declare const value: number;',
          );
          await writeText(
            fixture.path('node_modules/versioned/sub/package.json'),
            json({
              types: 'v6.d.ts',
              typesVersions: {
                '>=6.1': { '*': ['v7.d.ts'] },
                '*': { '*': ['v6.d.ts'] },
              },
            }),
          );
          for (const version of ['v6', 'v7'])
            await writeText(
              fixture.path(`node_modules/versioned/sub/${version}.d.ts`),
              'export declare const value: number;',
            );
        }
        fixture.config.regions!.checkers = {
          tsgo: { include: ['packages/**/tsconfig.json'] },
        };

        await linkInstalledPackage({
          installedName: '@typescript/native-preview',
          packageName: '@typescript/native-preview',
          rootDir: fixture.rootDir,
        });
        const graph = await fixture.prepare();
        expect(edgePairs(graph)).toEqual(
          ['nested-package', 'exports'].includes(variant)
            ? []
            : [
                [
                  fixture.path('packages/a/tsconfig.json'),
                  fixture.path('packages/shared/tsconfig.v6.json'),
                ],
              ],
        );
      },
    );
  },
);

describe('declaration compiler path identity', () => {
  it.skipIf(ts.sys.useCaseSensitiveFileNames).each(['tsc', 'vue-tsc'] as const)(
    'compares delegated paths by the actual %s Host key while retaining spelling',
    async (checker) => {
      const compilerOptions = {
        composite: true,
        declaration: true,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        types: [],
        skipDefaultLibCheck: true,
      };
      await withFixture(
        {
          'packages/a/tsconfig.json': filesConfig(['main.ts'], compilerOptions),
          'packages/a/main.ts':
            'import type {Value} from "../b/DECLARATIONS/API.js"; export const value: Value = 1;',
          'packages/b/tsconfig.json': filesConfig(
            ['declarations/api.d.ts'],
            compilerOptions,
          ),
          'packages/b/declarations/api.d.ts':
            'export type {Value} from "./model.js";',
          'packages/b/declarations/model.d.ts':
            'export type {Value} from "./leaf.js";',
          'packages/b/declarations/leaf.d.ts': 'export type Value = number;',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            [checker]: { include: ['packages/*/tsconfig.json'] },
          };

          const graph = await fixture.prepare();
          const validation = graph.dependencyAnalysis!.declarationValidation!;
          expect(validation.state, validation.diagnostics.join('\n')).toBe(
            'admitted',
          );
          const a = fixture.path('packages/a/tsconfig.json');
          const b = fixture.path('packages/b/tsconfig.json');
          const consumer = validation.receipts.find(
            (item) => item.sourceConfig === a,
          )!;
          const owner = validation.receipts.find(
            (item) => item.sourceConfig === b,
          )!;
          expect(consumer.mappings).toContainEqual(
            expect.objectContaining({
              file: fixture.path('packages/b/DECLARATIONS/API.d.ts'),
              sourceConfig: b,
              loaded: true,
            }),
          );
          for (const [receipt, directory, entry] of [
            [consumer, 'DECLARATIONS', 'API'],
            [owner, 'declarations', 'api'],
          ] as const) {
            const requests = [
              {
                file: fixture.path(`packages/b/${directory}/${entry}.d.ts`),
                target: fixture.path(`packages/b/${directory}/model.d.ts`),
                specifier: './model.js',
              },
              {
                file: fixture.path(`packages/b/${directory}/model.d.ts`),
                target: fixture.path(`packages/b/${directory}/leaf.d.ts`),
                specifier: './leaf.js',
              },
            ];
            for (const request of requests)
              expect(receipt.requests).toContainEqual(
                expect.objectContaining(request),
              );
          }
        },
      );
    },
  );

  it.each(['tsc', 'vue-tsc'] as const)(
    'admits an uncovered consumer alias through the real %s candidate',
    async (checker) => {
      const compilerOptions = {
        composite: true,
        declaration: true,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        types: [],
        skipDefaultLibCheck: true,
      };
      await withFixture(
        {
          'packages/a/tsconfig.json': filesConfig(
            ['main.ts', 'root.d.ts'],
            compilerOptions,
          ),
          'packages/a/main.ts':
            'import type {Value} from "./root.js"; export const value: Value = 1;',
          'packages/a/root.d.ts': 'export type {Value} from "../real/api.js";',
          'packages/b/tsconfig.json': filesConfig(
            ['alias/api.d.ts'],
            compilerOptions,
          ),
          'packages/real/api.d.ts': 'export type Value = number;',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            [checker]: { include: ['packages/*/tsconfig.json'] },
          };

          await symlink(
            fixture.path('packages/real'),
            fixture.path('packages/b/alias'),
            'junction',
          );
          const graph = await fixture.prepare();
          const a = fixture.path('packages/a/tsconfig.json');
          const b = fixture.path('packages/b/tsconfig.json');
          const real = fixture.path('packages/real/api.d.ts');
          expect(
            graph.dependencyEdges.some(
              (edge) => edge.fromConfigPath === a && edge.toConfigPath === b,
            ),
          ).toBe(false);
          expect(
            graph.dependencyAnalysis!.declarationContexts!.some(
              (decision) => decision.file.lexicalPath === real,
            ),
          ).toBe(false);
          const validation = graph.dependencyAnalysis!.declarationValidation!;
          expect(validation.state, validation.diagnostics.join('\n')).toBe(
            'admitted',
          );
          const receipt = validation.receipts.find(
            (item) => item.sourceConfig === a,
          )!;
          expect(
            receipt.requests.some((request) => request.target === real),
          ).toBe(true);
          const target = graph.sourceToDts.get(checker)!.get(a)!;
          const build = await execFileAsync(
            process.execPath,
            [
              requireFromTest.resolve(
                checker === 'tsc'
                  ? 'typescript/bin/tsc'
                  : 'vue-tsc/bin/vue-tsc.js',
              ),
              '--build',
              target,
              '--force',
              '--pretty',
              'false',
            ],
            { cwd: fixture.rootDir },
          );
          expect(build.stderr).toBe('');
        },
      );
    },
  );

  it('does not substitute another request Coverage sharing the same physical target', async () => {
    const compilerOptions = {
      composite: true,
      declaration: true,
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      target: 'ES2022',
      types: [],
      noLib: true,
    };
    await withFixture(
      {
        'packages/a/tsconfig.json': filesConfig(['main.ts'], compilerOptions),
        'packages/a/main.ts':
          'import {value as a} from "../b/real/value.js"; import {value as b} from "../b/alias/value.js"; export const sum = a+b;',
        'packages/b/tsconfig.json': filesConfig(
          ['real/value.ts', 'alias/value.ts'],
          compilerOptions,
        ),
        'packages/b/real/value.ts': 'export const value=1;',
      },
      async (fixture) => {
        await symlink(
          fixture.path('packages/b/real'),
          fixture.path('packages/b/alias'),
          'junction',
        );
        const graph = await fixture.prepare();
        const analysis = graph.dependencyAnalysis!;
        const a = fixture.path('packages/a/tsconfig.json');
        const b = fixture.path('packages/b/tsconfig.json');
        const snapshot = analysis
          .nativeEvidence!.map(observed)
          .find((entry) =>
            entry.snapshot.contexts.some(
              (context) =>
                context.inputs.sourceConfig === a &&
                context.authority.phase === 'locked',
            ),
          )!.snapshot;
        const obligations = snapshot.obligations.filter(
          (item) => item.targetConfigId === b,
        );
        expect(obligations.length).toBeGreaterThan(0);
        for (const obligation of obligations) {
          const own = snapshot.resolutions
            .filter((resolution) =>
              obligation.requestIds.includes(resolution.requestId),
            )
            .map((resolution) => resolution.target!);
          const projected = projectCompilationPrerequisite(
            snapshot,
            obligation,
            analysis.candidate!,
          );
          expect(projected).toBeDefined();
          expect(projected!.targetIdentities).toEqual(own);
          expect(
            projected!.coverage.map((coverage) => coverage.target.lexicalPath),
          ).toEqual(own.map((target) => target.lexicalPath));
          const missing = {
            ...snapshot,
            coverage: snapshot.coverage.filter(
              (coverage) => coverage.target.lexicalPath !== own[0]!.lexicalPath,
            ),
          };
          expect(
            projectCompilationPrerequisite(
              missing,
              obligation,
              analysis.candidate!,
            ),
          ).toBeUndefined();
        }
      },
    );
  });

  it
    .skipIf(ts.sys.useCaseSensitiveFileNames)
    .each([
      'module',
      'path',
      'json-module',
      'json-path',
      'json-transitive',
      'json-outputs',
    ] as const)(
    'matches case-variant consumer roots and listed JSON inputs by compiler host policy (%s)',
    async (variant) => {
      const compilerOptions = {
        composite: true,
        declaration: true,
        resolveJsonModule: true,
        forceConsistentCasingInFileNames: false,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['es5'],
        target: 'ES2022',
        types: [],
      };
      const isJsonPath = variant === 'json-path';
      const jsonFile = isJsonPath ? 'src/Data.JSON' : 'src/Data.json';
      const isJson = variant.startsWith('json-');
      const files: Record<string, string> = {
        'packages/a/tsconfig.json': json({
          compilerOptions,
          files: ['src/index.ts', isJson ? jsonFile : 'src/Foo.ts'],
          ...(variant === 'json-outputs' && {
            liminaOptions: {
              outputs: { rootDir: './src', outDir: './out' },
            },
          }),
        }),
        'packages/a/src/Foo.ts': 'export const value = 1;\n',
        [`packages/a/${jsonFile}`]: '{"value":1}\n',
        'packages/a/src/bridge.d.ts':
          'import data from "./data.json"; export type Value = typeof data;\n',
        'packages/a/src/index.ts':
          variant === 'module'
            ? 'import { value } from "./foo.js"; export const result = value;\n'
            : variant === 'path'
              ? '/// <reference path="./FOO.ts" />\nexport const result = 1;\n'
              : variant === 'json-path'
                ? '/// <reference path="./data.json" />\nexport const result = 1;\n'
                : variant === 'json-transitive'
                  ? 'import type { Value } from "./bridge.js"; export const result: Value = { value: 1 };\n'
                  : 'import data from "./data.json"; export const result: number = data.value;\n',
      };
      await withFixture(files, async (fixture) => {
        const graph = await fixture.prepare();
        expect(graph.dependencyEdges).toEqual([]);
        const sourceConfig = fixture.path('packages/a/tsconfig.json');
        const snapshot = graph
          .dependencyAnalysis!.nativeEvidence!.map(observed)
          .find((entry) =>
            entry.snapshot.contexts.some(
              (context) =>
                context.inputs.sourceConfig === sourceConfig &&
                context.authority.phase === 'locked',
            ),
          )!.snapshot;
        expect(
          snapshot.obligations.some(
            (obligation) =>
              obligation.existence.state === 'absent' &&
              obligation.existence.proof.ruleOrObservation ===
                'consumer-root-has-no-cross-unit-obligation',
          ),
        ).toBe(true);
        const entry = graph.sourceToDts.get('tsc')!.get(sourceConfig)!;
        const entries =
          variant === 'json-outputs'
            ? [
                entry,
                graph.configToOutputBuild.get('tsc')!.get(sourceConfig)!.path,
              ]
            : [entry];
        expect(
          ts
            .createSolutionBuilder(
              ts.createSolutionBuilderHost(ts.sys),
              entries,
              { force: true },
            )
            .build(),
        ).toBe(0);
      });
    },
  );

  it.skipIf(ts.sys.useCaseSensitiveFileNames)(
    'rejects an unlisted uppercase .JSON path directive on case-insensitive hosts',
    async () => {
      await withFixture(
        {
          'packages/a/tsconfig.json': filesConfig(['src/index.ts'], {
            composite: true,
            declaration: true,
            resolveJsonModule: true,
            forceConsistentCasingInFileNames: false,
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            target: 'ES2022',
            types: [],
          }),
          'packages/a/src/Data.JSON': '{"value":1}\n',
          'packages/a/src/index.ts':
            '/// <reference path="./Data.JSON" />\nexport const result = 1;\n',
        },
        async (fixture) => {
          await expect(fixture.prepare()).rejects.toThrow(
            'Generated JSON input is outside source membership',
          );
        },
      );
    },
  );
});
