import {
  presortedDecodedMap,
  type SourceMapSegment,
} from '@jridgewell/trace-mapping';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { svelte2tsx } from 'svelte2tsx';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { createImportAnalysisContext } from '../core/import-analysis/context';
import type { ImportRecord } from '../core/import-analysis/runner';
import { SvelteSemanticContextManager } from '../core/svelte-semantic/context';
import {
  createBoundedProgram,
  createGeneratedSemanticScript,
  observeSvelteNativeComponentRequests,
} from '../core/svelte-semantic/generated-script';
import { createSvelteModuleTarget } from '../core/svelte-semantic/module-resolution';
import { prepareSvelteSemanticDependencies } from '../core/svelte-semantic/preparation';
import { mapGeneratedRange } from '../core/svelte-semantic/source-mapping';
import { isSvelteTypeScriptSource } from '../core/svelte-semantic/source-records';
import {
  resolveSvelteSemanticToolchain,
  type SvelteSemanticToolchain,
} from '../core/svelte-semantic/toolchain';
import {
  SVELTE_SEMANTIC_ADAPTER_VERSION,
  type SvelteSemanticProject,
} from '../core/svelte-semantic/types';
import {
  bindVirtualFileSources,
  copyVirtualFiles,
} from '../domain/artifacts/virtual-files';
import { withAnalysisReads } from '../utils/analysis-input';
import { AnalysisInputDriftError } from '../utils/analysis-input-drift';
import { subscribeToolchainResolved } from '../utils/toolchain-observation';
import { createFixturePathResolver } from './helpers/path';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const requireFromTest = createRequire(import.meta.url);
const requireFromSvelte2Tsx = createRequire(
  requireFromTest.resolve('svelte2tsx/package.json'),
);
const compilerPath = requireFromSvelte2Tsx.resolve('svelte/compiler');
const compiler = requireFromSvelte2Tsx(
  compilerPath,
) as SvelteSemanticToolchain['compiler'];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

function createRecord(start: number, end: number): ImportRecord {
  return {
    domain: 'typescript',
    filePath: '/generated/App.svelte.tsx',
    kind: 'static',
    line: 1,
    locator: { occurrence: 0, sourceEnd: end, sourceStart: start },
    specifier: 'dep',
  };
}

function createTrace(
  mappings: SourceMapSegment[][],
  sources = ['/source/App.svelte'],
) {
  return presortedDecodedMap({
    mappings,
    names: [],
    sources,
    sourcesContent: sources.map(() => 'xyz'),
    version: 3,
  });
}

function mapRange(mappings: SourceMapSegment[][], sources?: string[]) {
  return mapGeneratedRange({
    generatedLineStarts: [0],
    generatedRecord: createRecord(0, 3),
    sourceFilePath: '/source/App.svelte',
    sourceLineStarts: [0],
    trace: createTrace(mappings, sources),
  });
}

function createToolchain(): SvelteSemanticToolchain {
  return {
    compiler,
    compilerPath,
    compilerVersion: compiler.VERSION ?? '4.0.0',
    transform: svelte2tsx,
    transformPath: requireFromTest.resolve('svelte2tsx'),
    transformVersion: '0.7.61',
    tsModule: ts,
    typeScriptPath: requireFromTest.resolve('typescript'),
    typeScriptVersion: ts.version,
  };
}

async function linkSvelteToolchain(root: string): Promise<void> {
  const fixturePath = createFixturePathResolver(root);
  await mkdir(fixturePath('node_modules'));
  for (const [name, manifestPath] of [
    ['svelte', requireFromSvelte2Tsx.resolve('svelte/package.json')],
    ['svelte2tsx', requireFromTest.resolve('svelte2tsx/package.json')],
    ['typescript', requireFromTest.resolve('typescript/package.json')],
  ]) {
    await symlink(
      path.dirname(manifestPath!),
      fixturePath('node_modules', name!),
      'junction',
    );
  }
}

async function createProject(options?: { ambientCss?: boolean }): Promise<{
  appPath: string;
  project: SvelteSemanticProject;
  sourceText: string;
}> {
  const temporaryRoot = await mkdtemp(
    path.join(tmpdir(), 'limina-svelte-semantic-'),
  );
  temporaryDirectories.push(temporaryRoot);
  const fixturePath = createFixturePathResolver(temporaryRoot);
  const rootDirectory = fixturePath();
  const appPath = fixturePath('App.svelte');
  const childPath = fixturePath('Child.svelte');
  const declarationPath = fixturePath('globals.d.ts');
  const sourceText = [
    '<script lang="ts">',
    '/// <reference types="vitest" />',
    'import Child from "./Child.svelte";',
    'import "./theme.css";',
    '</script>',
    '<Child />',
  ].join('\n');
  await mkdir(rootDirectory, { recursive: true });
  await writeFile(appPath, sourceText);
  await writeFile(childPath, '<p>child</p>');
  const fileNames = [appPath, childPath];
  if (options?.ambientCss === true) {
    await writeFile(
      declarationPath,
      "declare module '*.css' { const css: string; export default css }\n",
    );
    fileNames.push(declarationPath);
  }
  return {
    appPath,
    project: {
      adapterVersion: SVELTE_SEMANTIC_ADAPTER_VERSION,
      configPath: fixturePath('tsconfig.json'),
      extensions: ['.svelte'],
      fileNames,
      generation: 1,
      options: {
        allowJs: true,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
      },
      packageRootDir: rootDirectory,
      resolverConfigPath: fixturePath('tsconfig.json'),
    },
    sourceText,
  };
}

describe('Svelte strict generated dependency provenance', () => {
  it.each([
    { label: 'active', exports: { '.': './Child.svelte' }, stable: true },
    {
      label: 'inactive',
      exports: { '.': { never: './Child.svelte' } },
      stable: false,
    },
    {
      label: 'blocked types',
      exports: { '.': { types: null, default: './Child.svelte' } },
      stable: false,
    },
  ])(
    'uses the Svelte resolver host for a consumed self-name export ($label)',
    async ({ exports, stable }) => {
      const { project } = await createProject();
      const root = project.packageRootDir;
      const fixturePath = createFixturePathResolver(root);
      const manifest = {
        name: 'svelte-export-fixture',
        type: 'module',
        exports,
      };
      await writeFile(fixturePath('package.json'), JSON.stringify(manifest));
      await writeFile(fixturePath('tsconfig.json'), '{}');
      await linkSvelteToolchain(root);
      const importAnalysis = createImportAnalysisContext();
      try {
        const consumerPath = fixturePath('Consumer.svelte');
        await writeFile(
          consumerPath,
          `<script lang="ts">import Child from '${manifest.name}';</script><Child />`,
        );
        const prepared = importAnalysis.prepareCheckerSemanticDependencies({
          filePath: consumerPath,
          context: {
            configPath: project.configPath,
            resolverConfigPath: project.configPath,
            extensions: [...project.extensions],
            checkerPresets: [],
            semanticFamily: 'svelte',
            svelteSemanticProject: {
              ...project,
              fileNames: [...project.fileNames, consumerPath],
            },
          },
        });
        expect(prepared.kind).toBe('supported');
        if (prepared.kind !== 'supported')
          throw new Error(JSON.stringify(prepared));
        const fact = prepared.facts.find(
          (fact) => fact.importRecord.specifier === manifest.name,
        );
        expect(fact).toBeDefined();
        expect(fact!.target?.resolvedFileName ?? null).toBe(
          stable ? fixturePath('Child.svelte') : null,
        );
      } finally {
        importAnalysis.dispose?.();
      }
    },
  );

  it('accepts explicitly dense, monotonic, continuous mappings', () => {
    expect(
      mapRange([
        [
          [0, 0, 0, 0],
          [1, 0, 0, 1],
          [2, 0, 0, 2],
        ],
      ]),
    ).toEqual({ kind: 'mapped', range: { end: 3, start: 0 } });
  });

  it.each([
    {
      label: 'sparse gap',
      mappings: [
        [
          [0, 0, 0, 0],
          [2, 0, 0, 2],
        ],
      ],
    },
    {
      label: 'explicit unmapped segment',
      mappings: [[[0, 0, 0, 0], [1], [2, 0, 0, 2]]],
    },
    {
      label: 'backward original offset',
      mappings: [
        [
          [0, 0, 0, 0],
          [1, 0, 0, 2],
          [2, 0, 0, 1],
        ],
      ],
    },
    {
      label: 'forward original offset jump',
      mappings: [
        [
          [0, 0, 0, 0],
          [1, 0, 0, 2],
          [2, 0, 0, 3],
        ],
      ],
    },
  ] satisfies { label: string; mappings: SourceMapSegment[][] }[])(
    'fails closed for $label',
    ({ mappings }) => {
      expect(mapRange(mappings)).toMatchObject({
        kind: 'source-map-mismatch',
      });
    },
  );

  it('fails closed when one generated offset maps to another source', () => {
    expect(
      mapRange(
        [
          [
            [0, 0, 0, 0],
            [1, 1, 0, 1],
            [2, 0, 0, 2],
          ],
        ],
        ['/source/App.svelte', '/source/Other.svelte'],
      ),
    ).toMatchObject({ kind: 'source-map-mismatch' });
  });

  it('keeps wholly synthetic ranges as unmapped observations', () => {
    expect(mapRange([[]])).toEqual({
      kind: 'unmapped',
    });
  });
});

describe('Svelte public bounded semantic adapter', () => {
  it('keeps absolute Windows source-map paths from being rebased', () => {
    const filePath = 'C:/Users/runneradmin/App.svelte';
    const sourceText = '<script lang="ts">export const value = true</script>';
    const toolchain = createToolchain();
    const generated = createGeneratedSemanticScript({
      filePath,
      generated: toolchain.transform(sourceText, {
        filename: filePath,
        isTsFile: true,
        parse: toolchain.compiler.parse as never,
        version: toolchain.compilerVersion,
      }),
      toolchain,
      project: {
        adapterVersion: SVELTE_SEMANTIC_ADAPTER_VERSION,
        configPath: 'C:/Users/runneradmin/tsconfig.json',
        extensions: ['.svelte'],
        fileNames: [filePath],
        generation: 0,
        options: {},
        packageRootDir: 'C:/Users/runneradmin',
        resolverConfigPath: 'C:/Users/runneradmin/tsconfig.json',
      },
    });

    expect(generated.trace.resolvedSources).toEqual([filePath]);
  });

  it('uses the real public svelte2tsx tuple and generated semantic spelling', async () => {
    const fixture = await createProject();
    const preparation = prepareSvelteSemanticDependencies({
      ...fixture,
      filePath: fixture.appPath,
      toolchain: createToolchain(),
    });

    expect(preparation.kind).toBe('supported');
    if (preparation.kind !== 'supported') return;
    // svelte2tsx places this comment after generated imports, where TS does not treat it as a directive.
    expect(preparation.directSourceRecords).toEqual([]);
    expect(
      preparation.facts.map((fact) => ({
        evidence: fact.typeEvidence?.kind,
        resolvedBy: fact.target?.resolvedBy ?? null,
        specifier: fact.importRecord.specifier,
      })),
    ).toEqual([
      {
        evidence: undefined,
        resolvedBy: 'checker-source',
        specifier: './Child.svelte',
      },
      { evidence: undefined, resolvedBy: null, specifier: './theme.css' },
    ]);
    expect(
      preparation.facts.every(
        (fact) => fact.importRecord.filePath === fixture.appPath,
      ),
    ).toBe(true);
  });

  it('keeps NodeNext component observations for both package conditions under noResolve', async () => {
    const { appPath, project } = await createProject();
    const file = createFixturePathResolver(project.packageRootDir);
    const dual = createFixturePathResolver(file('node_modules/dual'));
    await mkdir(dual(), { recursive: true });
    await writeFile(file('package.json'), '{"type":"module"}');
    await writeFile(
      dual('package.json'),
      JSON.stringify({
        name: 'dual',
        type: 'module',
        exports: {
          './widget.svelte': {
            import: './import.svelte',
            require: './require.svelte',
          },
        },
      }),
    );
    await writeFile(dual('import.svelte'), '<p>import</p>');
    await writeFile(dual('require.svelte'), '<p>require</p>');
    const sourceText = [
      '<script lang="ts">',
      'import First from "dual/widget.svelte";',
      'import Second from "dual/widget.svelte";',
      '</script><First /><Second />',
    ].join('\n');
    await writeFile(appPath, sourceText);
    const reads = new EpochInputs();
    const preparation = reads.collect(() =>
      prepareSvelteSemanticDependencies({
        filePath: appPath,
        project: {
          ...project,
          options: {
            ...project.options,
            noLib: true,
            noResolve: true,
            types: [],
          },
        },
        sourceText,
        toolchain: createToolchain(),
      }),
    );
    if (preparation.kind === 'unsupported') throw new Error(preparation.reason);
    expect(preparation.facts).toHaveLength(2);
    for (const fact of preparation.facts)
      expect(fact).toMatchObject({
        compilationObligation: {
          state: 'absent',
          reason: 'compiler-noResolve-disables-module-input',
        },
        provenance: 'strict-source-map',
        resolutionMode: String(ts.ModuleKind.ESNext),
        target: {
          resolvedBy: 'checker-source',
          resolvedFileName: dual('import.svelte'),
        },
      });
    await reads.assertStable();
    await rm(dual('require.svelte'));
    await expect(reads.assertStable()).rejects.toThrow(AnalysisInputDriftError);
  });

  it('keeps type imports and repeated runtime occurrences at their original Svelte locations', async () => {
    const { appPath, project } = await createProject();
    const sourceText = [
      '<script lang="ts">',
      'import type { T } from "./shared";',
      'const one = require("./shared");',
      'const two = require.resolve("./shared");',
      'const three = require("./shared");',
      '</script>',
    ].join('\r\n');
    await writeFile(appPath, sourceText);
    const preparation = prepareSvelteSemanticDependencies({
      filePath: appPath,
      includeRuntimeOnly: true,
      project: {
        ...project,
        options: { ...project.options, noLib: true, types: [] },
      },
      sourceText,
      toolchain: createToolchain(),
    });
    if (preparation.kind === 'unsupported') throw new Error(preparation.reason);
    expect(
      preparation.facts.map(({ importRecord, runtimeOnly }) => {
        const { kind, line, locator } = importRecord;
        return [
          kind,
          line,
          locator.occurrence,
          sourceText.slice(locator.sourceStart, locator.sourceEnd),
          runtimeOnly === true,
        ];
      }),
    ).toEqual([
      ['import-type', 2, 0, '"./shared"', false],
      ['commonjs', 3, 0, '"./shared"', true],
      ['require-resolve', 4, 0, '"./shared"', true],
      ['commonjs', 5, 1, '"./shared"', true],
    ]);
  });

  it('reuses the transform across project views and resolves their imports independently', async () => {
    const { appPath, project } = await createProject();
    const file = createFixturePathResolver(project.packageRootDir);
    await linkSvelteToolchain(project.packageRootDir);
    await writeFile(
      appPath,
      '<script lang="ts">import { value } from "alias";</script><p>{value}</p>',
    );
    for (const name of ['a', 'b']) {
      await writeFile(
        file(`${name}.d.ts`),
        'export declare const value: string;',
      );
    }
    const manager = new SvelteSemanticContextManager();
    const prepare = (name: string, generation: number) => {
      const context = manager.acquire({
        ...project,
        generation,
        options: {
          ...project.options,
          noLib: true,
          types: [],
          paths: { alias: [file(`${name}.d.ts`)] },
        },
      });
      const result = context.prepare(appPath);
      expect(result.kind).toBe('supported');
      if (result.kind !== 'supported') throw new Error(result.reason);
      return result.facts.find(
        (fact) => fact.importRecord.specifier === 'alias',
      )?.target?.resolvedFileName;
    };
    try {
      const transform = vi.spyOn(
        manager.acquire(project).toolchain,
        'transform',
      );
      expect(prepare('a', 1)).toBe(file('a.d.ts'));
      expect(prepare('b', 1)).toBe(file('b.d.ts'));
      expect(transform).toHaveBeenCalledTimes(1);
      expect(prepare('b', 2)).toBe(file('b.d.ts'));
      expect(transform).toHaveBeenCalledTimes(1);
      await writeFile(appPath, '<p>no imports</p>');
      expect(prepare('b', 2)).toBeUndefined();
      expect(transform).toHaveBeenCalledTimes(2);
    } finally {
      manager.dispose();
    }
  });

  it('shares one bounded Program across prewarmed Svelte components while isolating broken siblings', async () => {
    const { appPath, project } = await createProject();
    const file = createFixturePathResolver(project.packageRootDir);
    await linkSvelteToolchain(project.packageRootDir);
    const childPath = file('Child.svelte');
    const leafPath = file('Leaf.svelte');
    const brokenPath = file('Broken.svelte');
    const helperPath = file('helper.ts');
    await writeFile(helperPath, 'export const value = 1;\n');
    await writeFile(
      appPath,
      '<script lang="ts">import Child from "./Child.svelte";</script><Child />',
    );
    await writeFile(
      childPath,
      '<script lang="ts">import Leaf from "./Leaf.svelte";</script><Leaf />',
    );
    await writeFile(
      leafPath,
      '<script lang="ts">import { value } from "./helper.js";</script><p>{value}</p>',
    );
    await writeFile(brokenPath, '<syntax-error>\n');
    const manager = new SvelteSemanticContextManager();
    try {
      const context = manager.acquire({
        ...project,
        fileNames: [appPath, childPath, leafPath, brokenPath, helperPath],
        options: {
          ...project.options,
          noLib: true,
          types: [],
        },
      });
      const observer = new AnalysisObserver(
        'svelte-prewarm',
        performance.now(),
      );
      const { appResult, childResult, leafResult } = runWithProfile(
        observer,
        () => {
          context.prewarmComponents([appPath, childPath, leafPath, brokenPath]);
          return {
            appResult: context.prepare(appPath),
            childResult: context.prepare(childPath),
            leafResult: context.prepare(leafPath),
          };
        },
      );
      observer.stop(true);
      const programCreates = observer
        .snapshot()
        .work.filter((entry) => entry.op === 'svelte-program-create');
      expect(programCreates).toHaveLength(1);
      expect(appResult.kind).toBe('supported');
      expect(childResult.kind).toBe('supported');
      expect(leafResult.kind).toBe('supported');
      if (
        appResult.kind !== 'supported' ||
        childResult.kind !== 'supported' ||
        leafResult.kind !== 'supported'
      ) {
        throw new Error('Expected healthy components to prepare cleanly.');
      }
      expect(
        appResult.facts.find(
          (fact) => fact.importRecord.specifier === './Child.svelte',
        )?.target?.resolvedFileName,
      ).toBe(childPath);
      expect(
        childResult.facts.find(
          (fact) => fact.importRecord.specifier === './Leaf.svelte',
        )?.target?.resolvedFileName,
      ).toBe(leafPath);
      expect(
        leafResult.facts.find(
          (fact) => fact.importRecord.specifier === './helper.js',
        )?.target?.resolvedFileName,
      ).toBe(helperPath);

      const brokenResult = context.prepare(brokenPath);
      expect(brokenResult).toMatchObject({
        kind: 'unsupported',
        stage: 'service-script-materialization',
      });
    } finally {
      manager.dispose();
    }
  });

  it('retains Svelte overlay priority and invalidation without reading a staged manifest', async () => {
    const { appPath, project } = await createProject();
    await linkSvelteToolchain(project.packageRootDir);
    const file = createFixturePathResolver(project.packageRootDir);
    const manifest = file('.limina', 'manifest.json');
    const manifestText = '{"version":7}\n';
    const read = vi.fn(() => manifestText);
    const digest = createHash('sha256').update(manifestText).digest('hex');
    const component =
      '<script lang="ts">import Child from "./Child.svelte";</script><Child />';
    const staged = bindVirtualFileSources(
      new Map([
        [appPath, component],
        [manifest, ''],
      ]),
      new Map([[manifest, { read, digest }]]),
    );
    const base = new Map([
      [appPath, '<p>base</p>'],
      [manifest, '{"version":6}'],
    ]);
    const view = copyVirtualFiles(base, staged);
    const manager = new SvelteSemanticContextManager();
    try {
      const acquire = (virtualFiles: ReadonlyMap<string, string>) =>
        manager.acquire({
          ...project,
          options: { ...project.options, noLib: true, types: [] },
          virtualFiles,
        });
      const context = acquire(view);
      const result = context.prepare(appPath);
      if (result.kind !== 'supported') throw new Error(result.reason);
      expect(
        result.facts.find(
          (fact) => fact.importRecord.specifier === './Child.svelte',
        )?.target?.resolvedFileName,
      ).toBe(file('Child.svelte'));
      const cloned = copyVirtualFiles(view);
      const isReused = acquire(cloned) === context;
      expect(isReused).toBe(true);
      cloned.set(appPath, '<p>replacement</p>');
      const updated = acquire(cloned);
      const isReplaced = updated !== context;
      expect(isReplaced).toBe(true);
      expect(updated.prepare(appPath)).toMatchObject({
        kind: 'supported',
        facts: [],
      });
      expect(read).not.toHaveBeenCalled();

      const ordinary = copyVirtualFiles(staged, base);
      expect(ordinary.get(manifest)).toBe('{"version":6}');
      expect(ordinary.get(appPath)).toBe('<p>base</p>');
      expect(read).not.toHaveBeenCalled();
      expect(view.get(manifest)).toBe(manifestText);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      manager.dispose();
    }
  });

  it('keeps an unresolved resource request without querying ambient TypeChecker evidence', async () => {
    const fixture = await createProject({ ambientCss: true });
    const preparation = prepareSvelteSemanticDependencies({
      ...fixture,
      filePath: fixture.appPath,
      toolchain: createToolchain(),
    });

    expect(preparation.kind).toBe('supported');
    if (preparation.kind !== 'supported') return;
    const css = preparation.facts.find(
      (fact) => fact.semanticSpecifier === './theme.css',
    );
    expect(css?.target).toBeNull();
    expect(css?.typeEvidence).toBeUndefined();
  });

  it('only opts into TSX generation for an explicit script lang', () => {
    expect(isSvelteTypeScriptSource('<script lang="ts"></script>')).toBe(true);
    expect(isSvelteTypeScriptSource('<script lang=typescript></script>')).toBe(
      true,
    );
    expect(isSvelteTypeScriptSource('<script></script>')).toBe(false);
    expect(
      isSvelteTypeScriptSource('<script type="text/typescript"></script>'),
    ).toBe(false);
  });
});

describe('Svelte bounded Program inputs', () => {
  it.each([false, true])(
    'keeps physical runtime resolution and input reads after component prewarm (generated alias: %s)',
    async (generatedAlias) => {
      const { appPath, project } = await createProject();
      const file = createFixturePathResolver(project.packageRootDir);
      await linkSvelteToolchain(project.packageRootDir);
      const main = file('main.ts');
      const peer = file('peer.ts');
      await writeFile(main, 'import "alias";');
      await writeFile(peer, 'export const value = 1;');
      const view = {
        ...project,
        fileNames: [appPath, main, peer],
        options: {
          ...project.options,
          noLib: true,
          types: [],
          jsx: ts.JsxEmit.Preserve,
          paths: { alias: generatedAlias ? [`${appPath}.tsx`, peer] : [peer] },
        },
      };
      const analysis = createImportAnalysisContext();
      const observer = new AnalysisObserver(
        'svelte-runtime',
        performance.now(),
      );
      const reads = new EpochInputs();
      try {
        const [importRecord] = analysis.collectImportsFromFile(
          main,
          project.packageRootDir,
        );
        const evidence = runWithProfile(observer, () => {
          analysis.prewarmSvelteComponents!({
            fileNames: [appPath],
            project: view,
          });
          return reads.run(() =>
            analysis.resolveCheckerRuntimeImportEvidence!({
              compilerOptions: view.options,
              context: {
                checkerPresets: [],
                extensions: [...view.extensions],
                semanticFamily: 'svelte',
                svelteSemanticProject: view,
              },
              importRecord: importRecord!,
            }),
          );
        });
        observer.stop(true);
        expect(evidence?.semanticEvidence?.target?.resolvedFileName).toBe(peer);
        if (!generatedAlias)
          expect(
            observer
              .snapshot()
              .work.filter((entry) => entry.op === 'svelte-program-create'),
          ).toHaveLength(1);
      } finally {
        analysis.dispose?.();
      }
      await reads.assertStable();
      await writeFile(main, 'import "changed";');
      await expect(reads.assertStable()).rejects.toThrow(
        AnalysisInputDriftError,
      );
    },
  );

  it('reads a transitive declaration once and propagates input drift', async () => {
    const { project } = await createProject();
    const file = createFixturePathResolver(project.packageRootDir);
    const main = file('main.ts');
    const peer = file('peer.d.ts');
    const text = 'export declare const peer: number;';
    await writeFile(main, 'import "./peer.js"; import "./foreign.js";');
    await writeFile(peer, text);
    await writeFile(file('foreign.ts'), 'export {};');
    const view = {
      ...project,
      fileNames: [main],
      options: { ...project.options, noLib: true, types: [] },
    };
    const toolchain = createToolchain();
    const collect = (onRead: () => void) =>
      withAnalysisReads(
        (input) => {
          if (
            input.path === peer &&
            input.descriptor?.kind === 'typescript-content'
          )
            onRead();
        },
        () => createBoundedProgram({ project: view, toolchain }).program,
      );
    const read = vi.fn();
    expect(collect(read).getSourceFile(peer)?.text).toBe(text);
    expect(read).toHaveBeenCalledTimes(1);
    const drift = new AnalysisInputDriftError(peer);
    expect(() =>
      collect(() => {
        throw drift;
      }),
    ).toThrow(drift);
  });

  it('revisits a root granted support by a later reference without expanding unrelated implementations', async () => {
    const { project } = await createProject();
    const file = createFixturePathResolver(project.packageRootDir);
    await writeFile(
      file('main.ts'),
      'import "./owned.js"; import "./chain.js"; import "./foreign.js";',
    );
    await writeFile(file('owned.ts'), 'import "./later.js";');
    await writeFile(file('chain.d.ts'), '/// <reference path="./owned.ts" />');
    await writeFile(file('later.ts'), 'export {};');
    await writeFile(file('foreign.ts'), 'export {};');
    const { program, compilerRequests } = createBoundedProgram({
      project: {
        ...project,
        fileNames: [file('main.ts'), file('owned.ts')],
        options: { ...project.options, noLib: true, types: [] },
      },
      toolchain: createToolchain(),
    });
    expect(program.getSourceFile(file('later.ts'))).toBeDefined();
    expect(program.getSourceFile(file('foreign.ts'))).toBeUndefined();
    expect(
      compilerRequests.moduleResolutions
        .filter(({ literal }) => literal.text === './foreign.js')
        .map(({ result }) => result.resolvedModule?.resolvedFileName),
    ).toEqual([file('foreign.ts')]);
  });
});

describe('Svelte occurrence-specific conditional exports', () => {
  it('binds physical TSX and CommonJS root occurrences to their Svelte component branches', async () => {
    const { project } = await createProject();
    const file = createFixturePathResolver(project.packageRootDir);
    const app = file('entry.tsx');
    const commonjs = file('other.cjs');
    await writeFile(
      file('package.json'),
      JSON.stringify({
        name: 'components',
        type: 'module',
        exports: { import: './App.svelte', require: './Child.svelte' },
      }),
    );
    await writeFile(
      app,
      [
        'import type A from "components";',
        'import type B from "components" with { "resolution-mode": "require" };',
        'export const element = <p />;',
      ].join('\n'),
    );
    await writeFile(commonjs, 'module.exports = require("components");');
    const toolchain = createToolchain();
    const view = {
      ...project,
      fileNames: [...project.fileNames, app, commonjs],
      options: {
        ...project.options,
        allowArbitraryExtensions: true,
        jsx: ts.JsxEmit.Preserve,
        noLib: true,
        types: [],
      },
    };
    const collect = (virtualFiles?: ReadonlyMap<string, string>) =>
      observeSvelteNativeComponentRequests(
        { ...view, virtualFiles },
        toolchain,
      ).map(({ record, mode, raw }) => [
        record.filePath,
        record.line,
        mode,
        createSvelteModuleTarget(raw?.resolvedModule, toolchain.tsModule)
          ?.resolvedFileName,
      ]);
    const expected = [
      [app, 1, ts.ModuleKind.ESNext, file('App.svelte')],
      [app, 2, ts.ModuleKind.CommonJS, file('Child.svelte')],
      [commonjs, 1, ts.ModuleKind.CommonJS, file('Child.svelte')],
    ];
    expect(collect()).toEqual(expected);
    expect(collect(new Map([[app, 'import "staged-only";']]))).toEqual(
      expected,
    );
  });

  it('rejects a missing physical root even when the execution view has staged text', async () => {
    const { project } = await createProject();
    const missing = createFixturePathResolver(project.packageRootDir)(
      'missing.ts',
    );
    expect(() =>
      observeSvelteNativeComponentRequests(
        {
          ...project,
          fileNames: [missing],
          options: { ...project.options, noLib: true, types: [] },
          virtualFiles: new Map([[missing, 'export {};']]),
        },
        createToolchain(),
      ),
    ).toThrow();
  });

  it('propagates a rejected physical root read instead of collecting empty source', async () => {
    const { project } = await createProject();
    const file = createFixturePathResolver(project.packageRootDir)('entry.ts');
    await writeFile(file, 'import "./Child.svelte";');
    const view = {
      ...project,
      fileNames: [file],
      options: { ...project.options, noLib: true, types: [] },
    };
    const toolchain = createToolchain();
    const drift = new AnalysisInputDriftError(file);
    const collect = (rejectRead?: number) => {
      let reads = 0;
      const requests = withAnalysisReads(
        (input) => {
          if (
            input.path === file &&
            input.descriptor?.kind === 'typescript-content'
          ) {
            if (++reads === rejectRead) throw drift;
          }
        },
        () => observeSvelteNativeComponentRequests(view, toolchain),
      );
      return { reads, requests };
    };
    const control = collect();
    expect(control.requests.map(({ record }) => record.specifier)).toEqual([
      './Child.svelte',
    ]);
    expect(control.reads).toBeGreaterThan(0);
    for (let read = 1; read <= control.reads; read++)
      expect(() => collect(read)).toThrow(drift);
  });

  it.each(['nodenext-static', 'node16-dynamic', 'bundler-require'])(
    'agrees with the generated TypeScript Program: %s',
    async (variant) => {
      const sourceText =
        variant === 'nodenext-static'
          ? '<script lang="ts">import type { Branch } from "dep"; let branch: Branch = "import";</script><p>{branch}</p>'
          : variant === 'node16-dynamic'
            ? '<script lang="ts">async function load() { const module = await import("dep"); const branch: "import" = module.branch; return branch; }</script><p>{load()}</p>'
            : '<script lang="ts">import type { Branch } from "dep" with { "resolution-mode": "require" }; let branch: Branch = "require";</script><p>{branch}</p>';
      const fixture = await createSemanticRepairFixture({
        'package.json': '{"type":"module"}',
        'App.svelte': sourceText,
        'node_modules/dep/package.json':
          '{"name":"dep","type":"module","exports":{"import":"./import.mts","require":"./require.cts"}}',
        'node_modules/dep/import.mts':
          'export type Branch = "import"; export const branch: Branch = "import";',
        'node_modules/dep/require.cts':
          'export type Branch = "require"; export const branch: Branch = "require";',
      });
      const compilerOptions: ts.CompilerOptions = {
        module:
          variant === 'bundler-require'
            ? ts.ModuleKind.ESNext
            : variant === 'node16-dynamic'
              ? ts.ModuleKind.Node16
              : ts.ModuleKind.NodeNext,
        moduleResolution:
          variant === 'bundler-require'
            ? ts.ModuleResolutionKind.Bundler
            : variant === 'node16-dynamic'
              ? ts.ModuleResolutionKind.Node16
              : ts.ModuleResolutionKind.NodeNext,
        target: ts.ScriptTarget.ES2022,
        types: [],
        noEmit: true,
      };
      const project: SvelteSemanticProject = {
        adapterVersion: SVELTE_SEMANTIC_ADAPTER_VERSION,
        configPath: fixture.path('tsconfig.json'),
        extensions: ['.svelte'],
        fileNames: [fixture.path('App.svelte')],
        generation: 0,
        options: compilerOptions,
        packageRootDir: fixture.root,
        resolverConfigPath: fixture.path('tsconfig.json'),
      };
      try {
        const toolchain = createToolchain();
        const generated = toolchain.transform(sourceText, {
          filename: fixture.path('App.svelte'),
          isTsFile: true,
          parse: compiler.parse as never,
          version: toolchain.compilerVersion,
        });
        await writeFile(fixture.path('App.svelte.tsx'), generated.code);
        const captured: {
          target: string | undefined;
          mode: ts.ResolutionMode;
        }[] = [];
        const host = ts.createCompilerHost(compilerOptions);
        host.resolveModuleNameLiterals = (
          literals,
          containingFile,
          redirectedReference,
          options,
          sourceFile,
        ) =>
          literals.map((literal) => {
            const mode = ts.getModeForUsageLocation(
              sourceFile,
              literal,
              options,
            );
            const resolved = ts.resolveModuleName(
              literal.text,
              containingFile,
              options,
              host,
              undefined,
              redirectedReference,
              mode,
            );
            if (literal.text === 'dep')
              captured.push({
                target: resolved.resolvedModule?.resolvedFileName,
                mode,
              });
            return resolved;
          });
        ts.createProgram({
          rootNames: [fixture.path('App.svelte.tsx')],
          options: compilerOptions,
          host,
        });
        const preparation = prepareSvelteSemanticDependencies({
          filePath: fixture.path('App.svelte'),
          project,
          sourceText,
          toolchain,
        });
        expect(preparation.kind).toBe('supported');
        if (preparation.kind !== 'supported')
          throw new Error(preparation.reason);
        const fact = preparation.facts.find(
          (fact) => fact.semanticSpecifier === 'dep',
        )!;
        const expectedTarget = fixture.path(
          'node_modules/dep',
          variant === 'bundler-require' ? 'require.cts' : 'import.mts',
        );
        expect(captured).toEqual([
          {
            target: expectedTarget,
            mode:
              variant === 'bundler-require'
                ? ts.ModuleKind.CommonJS
                : ts.ModuleKind.ESNext,
          },
        ]);
        expect(fact.target?.resolvedFileName).toBe(expectedTarget);
        expect(fact.resolutionMode).toBe(String(captured[0]!.mode));
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('shares immutable physical default-lib SourceFiles across Svelte bounded Programs while isolating virtual overlays', async () => {
    const first = await createProject();
    const second = await createProject();
    await linkSvelteToolchain(first.project.packageRootDir);
    await linkSvelteToolchain(second.project.packageRootDir);
    const firstHelper = createFixturePathResolver(first.project.packageRootDir)(
      'helper.ts',
    );
    const secondHelper = createFixturePathResolver(
      second.project.packageRootDir,
    )('helper.ts');
    await writeFile(firstHelper, 'export const a: number = 1;\n');
    await writeFile(secondHelper, 'export const b: number = 2;\n');
    const manager = new SvelteSemanticContextManager();
    try {
      const firstContext = manager.acquire({
        ...first.project,
        fileNames: [...first.project.fileNames, firstHelper],
        options: {
          ...first.project.options,
          lib: ['lib.es5.d.ts'],
          noLib: false,
          types: [],
        },
      });
      const secondContext = manager.acquire({
        ...second.project,
        fileNames: [...second.project.fileNames, secondHelper],
        options: {
          ...second.project.options,
          lib: ['lib.es5.d.ts'],
          noLib: false,
          types: [],
        },
      });
      const firstLibrary = firstContext.boundedProgram.program
        .getSourceFiles()
        .find((sourceFile) => sourceFile.fileName.endsWith('/lib.es5.d.ts'));
      const secondLibrary = secondContext.boundedProgram.program
        .getSourceFiles()
        .find((sourceFile) => sourceFile.fileName.endsWith('/lib.es5.d.ts'));
      expect(firstLibrary).toBeDefined();
      expect(secondLibrary).toBe(firstLibrary);

      const overlayLibrary = createBoundedProgram({
        project: {
          ...secondContext.project,
          virtualFiles: new Map([
            [firstLibrary!.fileName, 'declare const virtualLib: 1;\n'],
          ]),
        },
        toolchain: secondContext.toolchain,
      }).program.getSourceFile(firstLibrary!.fileName);
      expect(overlayLibrary).toBeDefined();
      expect(overlayLibrary).not.toBe(firstLibrary);
      expect(overlayLibrary?.text).toContain('virtualLib');
    } finally {
      manager.dispose();
    }
  });

  it('memoizes Svelte toolchain discovery while notifying observers and invalidating on leaf removal', async () => {
    const { project } = await createProject();
    await linkSvelteToolchain(project.packageRootDir);
    const observedScopes: string[] = [];
    const unsubscribe = subscribeToolchainResolved((observation) => {
      observedScopes.push(observation.scopeDir);
    });
    try {
      const first = resolveSvelteSemanticToolchain(project.packageRootDir);
      const second = resolveSvelteSemanticToolchain(project.packageRootDir);
      expect(second).not.toBe(first);
      expect(second.tsModule).toBe(first.tsModule);
      expect(second.compiler).toBe(first.compiler);
      expect(observedScopes).toEqual([
        project.packageRootDir,
        project.packageRootDir,
      ]);

      await rm(path.join(project.packageRootDir, 'node_modules/svelte'), {
        force: true,
        recursive: true,
      });
      expect(() =>
        resolveSvelteSemanticToolchain(project.packageRootDir),
      ).toThrow(/svelte/u);
    } finally {
      unsubscribe();
    }
  });
});
