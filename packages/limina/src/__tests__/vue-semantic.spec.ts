import { parseCheckerProjectConfigForContext } from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import { createAnalysisProviders, planCapabilitySubscriptions } from '#core';
import { withCallerEnvironmentTracker } from '#utils/request-signal';
import { subscribeToolchainResolved } from '#utils/toolchain-observation';
import { mkdir, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVueOverlaySystem } from '../checker/vue-semantic-overlay';
import {
  createUnsupportedVueToolchainCompatibilityError,
  resolveVueSemanticAdapter,
  resolveVueSemanticToolchain,
} from '../checker/vue-semantic-toolchain';
import { loadConfig } from '../config/loader';
import { createImportAnalysisContext } from '../core/import-analysis/context';
import { collectTypeScriptSourceTextImports } from '../core/import-analysis/typescript-imports';
import { collectVueCompilerSource } from '../core/vue-semantic/compiler-source';
import { VueSemanticContextManager } from '../core/vue-semantic/context';
import { prepareVueSemanticDependencies } from '../core/vue-semantic/preparation';
import { resolveVueReferenceDirective } from '../core/vue-semantic/reference-directives';
import { resolveVueSemanticImport } from '../core/vue-semantic/resolution';
import { isRunGraphCheckImpl, runGraphExportImpl } from '../graph-check/runner';
import { LiminaPreflightManager } from '../preflight/manager';
import {
  createTemporaryDirectory,
  writeFiles,
  writeText,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createTestMetricsRecorder } from './helpers/metrics';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

const requireFromTest = createRequire(import.meta.url);
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

function trackDisposable<Resource extends { dispose?: () => void }>(
  resource: Resource,
): Resource {
  cleanups.push(() => {
    resource.dispose?.();
  });
  return resource;
}

function createManager(
  metrics?: ReturnType<typeof createTestMetricsRecorder>,
): VueSemanticContextManager {
  return trackDisposable(new VueSemanticContextManager(metrics));
}

async function createFixture(
  files: Record<string, string>,
  options: { linkVueTsc?: boolean } = {},
): Promise<{
  path: (...segments: string[]) => string;
  rootDir: string;
}> {
  const rootDirectory = await createTemporaryDirectory('limina-vue-semantic-');
  cleanups.push(() => rm(rootDirectory, { force: true, recursive: true }));
  await writeFiles(rootDirectory, {
    'node_modules/vue/index.d.ts': 'export {}\n',
    'node_modules/vue/package.json':
      '{"name":"vue","version":"3.5.0","types":"index.d.ts"}\n',
    'package.json': '{"name":"fixture","private":true}\n',
    ...files,
  });
  if (options.linkVueTsc !== false) {
    const vueTscManifest = requireFromTest.resolve('vue-tsc/package.json');
    const vueTscTarget = path.dirname(vueTscManifest);
    const vueTscLink = path.join(rootDirectory, 'node_modules/vue-tsc');
    await mkdir(path.dirname(vueTscLink), { recursive: true });
    await symlink(vueTscTarget, vueTscLink, 'junction');
  }
  return {
    path: createFixturePathResolver(rootDirectory),
    rootDir: rootDirectory,
  };
}

function config(
  options: {
    target?: string;
    vueCompilerOptions?: Record<string, unknown>;
  } = {},
): string {
  return `${JSON.stringify(
    {
      compilerOptions: {
        allowArbitraryExtensions: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        target: options.target ?? 'ES2022',
        types: [],
      },
      include: ['src/**/*'],
      vueCompilerOptions: options.vueCompilerOptions,
    },
    null,
    2,
  )}\n`;
}

function rawTsconfig(
  compilerOptions: Record<string, unknown>,
  selection: { files?: string[]; include?: string[] },
): string {
  return JSON.stringify({
    compilerOptions: { types: [], ...compilerOptions },
    ...selection,
  });
}

function parseIdentity(options: {
  rootDir: string;
  virtualFiles?: ReadonlyMap<string, string>;
}) {
  const configPath = path.join(options.rootDir, 'tsconfig.json');
  const parsed = parseCheckerProjectConfigForContext({
    configPath,
    context: { checkerPresets: ['vue-tsc'], extensions: [] },
    projectRootDir: options.rootDir,
    virtualFiles: options.virtualFiles,
  });
  if (parsed.vueSemanticIdentity === undefined) {
    throw new Error('Fixture did not create a Vue semantic identity.');
  }
  return parsed.vueSemanticIdentity;
}

async function setupVueContext(
  files: Record<string, string>,
  metrics?: ReturnType<typeof createTestMetricsRecorder>,
) {
  const fixture = await createFixture(files);
  const manager = createManager(metrics);
  const identity = parseIdentity({ rootDir: fixture.rootDir });
  const context = manager.acquire(identity);
  return { context, fixture, identity, manager };
}

function strictSourceMapFacts(
  prepared: ReturnType<typeof prepareVueSemanticDependencies>,
) {
  return prepared.kind === 'supported'
    ? prepared.facts.filter((fact) => fact.provenance === 'strict-source-map')
    : [];
}

function nextIdentity(
  identity: ReturnType<typeof parseIdentity>,
  suffix: string,
) {
  return {
    ...identity,
    generation: identity.generation + 1,
    id: `${identity.id}:${suffix}`,
  };
}

function expectUnsupportedVueToolchainMessage(error: unknown): void {
  const message = String(error);
  expect(message).toContain('Unsupported vue-tsc toolchain:');
  expect(message).toContain('upgrade, downgrade, or reinstall vue-tsc');
  expect(message).not.toContain('pnpm add -D @vue/language-core');
  expect(message).not.toContain('pnpm add -D @volar/typescript');
}

describe('Vue semantic architecture', () => {
  it.each([false, true])(
    'matches path directives against the first host snapshot (changed=%s)',
    async (changed) => {
      const source =
        '/// <reference path="./one.d.ts" />\n/// <reference path="./two.d.ts" />\nexport {};';
      const { context, fixture, identity, manager } = await setupVueContext({
        'src/index.ts': source,
        'src/one.d.ts': 'export type One = 1;',
        'src/two.d.ts': 'export type Two = 2;',
        'src/App.vue': '<template />',
        'tsconfig.json': config(),
      });
      const file = fixture.path('src/index.ts');
      const programFile = context.program.getSourceFile(file)!;
      const record = collectVueCompilerSource(context, file)!.find(
        (entry) => entry.specifier === './two.d.ts',
      )!;
      const text = changed ? source.replace('two.d.ts', 'one.d.ts') : source;
      if (changed)
        vi.spyOn(
          context.languageServiceHost,
          'getScriptSnapshot',
        ).mockReturnValueOnce(ts.ScriptSnapshot.fromString(text));
      const result = resolveVueReferenceDirective({
        identity,
        manager,
        importRecord: {
          ...record,
          locator: { ...record.locator, occurrence: 0 },
        },
        oxc: null,
      });
      if (changed)
        expect(result.semanticFailure?.stage).toBe('source-map-mismatch');
      else
        expect(result.typescript?.resolvedFileName).toBe(
          fixture.path('src/two.d.ts'),
        );
      const syntax = context.getSemanticSourceFile(file)!;
      expect(syntax).not.toBe(programFile);
      expect(syntax.text).toBe(text);
    },
  );

  it.each<{
    exportTarget: unknown;
    label: string;
    module?: string;
    stable: boolean;
  }>([
    { label: 'active', exportTarget: './src/Widget.vue', stable: true },
    {
      label: 'NodeNext import',
      module: 'NodeNext',
      exportTarget: { import: './src/Widget.vue' },
      stable: true,
    },
    {
      label: 'Node16 import',
      module: 'Node16',
      exportTarget: { import: './src/Widget.vue' },
      stable: true,
    },
    {
      label: 'NodeNext require',
      module: 'NodeNext',
      exportTarget: { require: './src/Widget.vue' },
      stable: true,
    },
    {
      label: 'mixed runtime branch',
      module: 'NodeNext',
      exportTarget: { import: './src/Widget.vue', require: './runtime.cjs' },
      stable: true,
    },
    {
      label: 'NodeNext blocked',
      module: 'NodeNext',
      exportTarget: {
        types: null,
        import: './src/Widget.vue',
        require: './src/Widget.vue',
      },
      stable: false,
    },
    {
      label: 'inactive',
      exportTarget: { never: './src/Widget.vue' },
      stable: false,
    },
    {
      label: 'null',
      exportTarget: { types: null, default: './src/Widget.vue' },
      stable: false,
    },
  ])(
    'uses the Vue host for a consumed self-name export ($label)',
    async ({ exportTarget, stable, module, label }) => {
      const manifest = {
        name: 'vue-export-fixture',
        private: true,
        type: 'module',
        exports: { '.': exportTarget },
      };
      const isRequire = label === 'NodeNext require';
      const consumerRelativePath = isRequire
        ? 'src/consumer.cts'
        : 'src/consumer.mts';
      const sourceText = isRequire
        ? `import value = require('${manifest.name}'); void value;`
        : `import value from '${manifest.name}'; void value;`;
      const fixture = await createFixture({
        'package.json': JSON.stringify(manifest),
        'src/Widget.vue': '<script setup lang="ts">const value = 1;</script>',
        'runtime.cjs': 'module.exports = {};',
        [consumerRelativePath]: sourceText,
        'tsconfig.json':
          module === undefined
            ? config()
            : rawTsconfig(
                { module, moduleResolution: module },
                { include: ['src/**/*'] },
              ),
      });
      const consumerPath = fixture.path(consumerRelativePath);
      const importAnalysis = trackDisposable(createImportAnalysisContext());
      const identity = parseIdentity({ rootDir: fixture.rootDir });
      const configPath = fixture.path('tsconfig.json');
      const record = collectTypeScriptSourceTextImports({
        filePath: consumerPath,
        sourceText,
      })[0]!;
      const evidence = importAnalysis.resolveCheckerImportEvidence(
        record,
        consumerPath,
        identity.options,
        {
          configPath,
          resolverConfigPath: configPath,
          extensions: ['.ts', '.vue'],
          checkerPresets: ['vue-tsc'],
          semanticFamily: 'vue',
          vueSemanticIdentity: identity,
        },
      );
      expect(evidence.semanticFailure).toBeUndefined();
      expect(evidence.semanticEvidence?.target?.resolvedFileName ?? null).toBe(
        stable ? fixture.path('src/Widget.vue') : null,
      );
    },
  );

  it.each([
    ['index.mts', 'commonjs', 'NodeNext'],
    ['index.cts', 'module', 'NodeNext'],
    ['index.ts', 'module', 'Node16'],
    ['index.ts', 'commonjs', 'Node16'],
    ['index.ts', 'module', 'ESNext'],
  ])(
    'matches the Vue compiler format lazily for %s (%s, %s)',
    async (file, packageType, module) => {
      const source =
        'import { branch } from "dual"; export const load = () => import("dual");';
      const metrics = createTestMetricsRecorder();
      const { context, fixture, identity, manager } = await setupVueContext(
        {
          'package.json': JSON.stringify({
            name: 'fixture',
            private: true,
            type: packageType,
          }),
          [`src/${file}`]: source,
          'src/App.vue': '<script setup lang="ts">const value = 1;</script>',
          'node_modules/dual/package.json': JSON.stringify({
            name: 'dual',
            type: 'module',
            exports: {
              '.': {
                import: { types: './import.d.mts' },
                require: { types: './require.d.cts' },
              },
            },
          }),
          'node_modules/dual/import.d.mts':
            'export declare const branch: "import";',
          'node_modules/dual/require.d.cts':
            'export declare const branch: "require";',
          'tsconfig.json': rawTsconfig(
            {
              module,
              moduleResolution: module === 'ESNext' ? 'Bundler' : module,
              target: 'ES2022',
            },
            { include: ['src/**/*'] },
          ),
        },
        metrics,
      );
      const filePath = fixture.path('src', file);
      const fresh = context.getSemanticSourceFile(filePath)!;
      const results = collectTypeScriptSourceTextImports({
        filePath,
        sourceText: source,
      }).map((importRecord) =>
        resolveVueSemanticImport({ identity, importRecord, manager }),
      );
      expect(
        metrics
          .snapshot()
          .filter((metric) => metric.name === 'vue-program-create'),
      ).toEqual([]);
      const program = context.program;
      const actual = program.getSourceFile(filePath)!;
      expect(fresh.impliedNodeFormat).toBe(actual.impliedNodeFormat);
      const oracle: { mode: string; target: string | undefined }[] = [];
      const tsModule = context.tsModule;
      const visit = (node: import('typescript').Node): void => {
        if (tsModule.isStringLiteralLike(node) && node.text === 'dual') {
          oracle.push({
            mode: String(
              tsModule.getModeForUsageLocation(actual, node, identity.options),
            ),
            target: program
              .getTypeChecker()
              .getSymbolAtLocation(node)
              ?.declarations?.[0]?.getSourceFile().fileName,
          });
        }
        tsModule.forEachChild(node, visit);
      };
      visit(actual);
      expect(oracle).toHaveLength(2);
      expect(oracle.every((item) => item.target !== undefined)).toBe(true);
      const normalizedResults = results.map((result) =>
        result.kind === 'resolved'
          ? {
              mode: result.resolutionMode,
              target: result.resolution?.resolvedFileName,
            }
          : result,
      );
      const expectedOracle = oracle.map((item) => ({
        ...item,
        target: toPortablePath(item.target!),
      }));
      expect(normalizedResults).toEqual(expectedOracle);
    },
  );

  async function createExportFixture() {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages: []\n',
      'package.json': '{"name":"fixture","private":true,"type":"module"}\n',
      'src/App.vue':
        '<script setup lang="ts">import value from "./value";</script><template>{{ value }}</template>\n',
      'src/value.ts': 'export default 1;\n',
      'tsconfig.json': config(),
    });
    const liminaConfig: ResolvedLiminaConfig = withFixtureGovernanceRoot({
      configPath: fixture.path('limina.config.mjs'),
      rootDir: fixture.rootDir,
      regions: { checkers: { 'vue-tsc': { include: ['tsconfig.json'] } } },
    });
    return { ...fixture, config: liminaConfig };
  }

  it.each([
    { entry: 'index.mts', cache: false },
    { entry: 'App.vue', cache: true },
  ])(
    'resolves a Vue runtime-only request once during Graph Check ($entry, cache $cache)',
    async ({ entry, cache }) => {
      const request = 'void require.resolve("#condition");';
      const fixture = await createFixture({
        'limina.config.mjs': `export default {regions:{checkers:{'vue-tsc':{include:['tsconfig.json']}}}};`,
        'pnpm-workspace.yaml': 'packages: []\n',
        'package.json': JSON.stringify({
          name: 'fixture',
          private: true,
          type: 'module',
          imports: {
            '#condition': {
              import: './src/imported.d.mts',
              require: './src/required.d.cts',
            },
          },
        }),
        'src/imported.d.mts': 'export type Mode = "import";',
        'src/required.d.cts': 'export type Mode = "require";',
        [`src/${entry}`]:
          entry === 'App.vue'
            ? `<script setup lang="ts">${request}</script><template><div/></template>`
            : `export {}; ${request}`,
        'tsconfig.json': rawTsconfig(
          { module: 'NodeNext', noLib: true },
          {
            files: [`src/${entry}`, 'src/imported.d.mts', 'src/required.d.cts'],
          },
        ),
      });
      const liminaConfig = await loadConfig({
        configPath: fixture.path('limina.config.mjs'),
      });
      const subscriptionPlan = planCapabilitySubscriptions(['graph:check']);
      const preflight = trackDisposable(
        new LiminaPreflightManager({
          config: liminaConfig,
          analysisCache: cache,
          subscriptionPlan,
        }),
      );
      const acquire = VueSemanticContextManager.prototype.acquire;
      const seen = new WeakSet<ReturnType<typeof acquire>>();
      const resolves = vi.fn();
      vi.spyOn(
        VueSemanticContextManager.prototype,
        'acquire',
      ).mockImplementation(function (
        this: VueSemanticContextManager,
        identity,
      ) {
        const context = acquire.call(this, identity);
        if (!seen.has(context)) {
          seen.add(context);
          const resolve = context.resolveRuntimeModule;
          vi.spyOn(context, 'resolveRuntimeModule').mockImplementation(
            (...requestArguments) => {
              if (requestArguments[1].text === '#condition')
                resolves(context.analysisTrace !== undefined);
              return resolve(...requestArguments);
            },
          );
        }
        return context;
      });

      await expect(
        isRunGraphCheckImpl(liminaConfig, { preflight }),
      ).resolves.toBe(true);
      const graph = await preflight.ensureGeneratedGraph();
      const unit = graph.governedSources
        .get('vue-tsc')!
        .get(fixture.path('tsconfig.json'))!;
      const runtime = preflight.providers.facts
        .createSubscribedView(subscriptionPlan)
        .getRuntimeProjectDependencies(unit);
      const importRecord = expect.objectContaining({
        filePath: fixture.path('src', entry),
        kind: 'require-resolve',
        specifier: '#condition',
      });
      expect(runtime.dependencies).toContainEqual(
        expect.objectContaining({
          importRecord,
          referenceRequirement: null,
          resolutionMode: 'require',
          resolvedFilePath: fixture.path('src/required.d.cts'),
        }),
      );
      expect(resolves).toHaveBeenCalledOnce();
      expect(resolves).toHaveBeenCalledWith(cache);
    },
  );

  it.each([false, true])(
    'releases internally owned graph-export contexts after success or failure (%s)',
    async (failOutput) => {
      const fixture = await createExportFixture();
      const acquire = vi.spyOn(VueSemanticContextManager.prototype, 'acquire');
      const dispose = vi.spyOn(LiminaPreflightManager.prototype, 'dispose');
      const identities = new Set<string>();

      for (let iteration = 0; iteration < 3; iteration += 1) {
        acquire.mockClear();
        const exportGraph = runGraphExportImpl(fixture.config, {
          outputPath: failOutput
            ? fixture.path('src/App.vue/graph.json')
            : undefined,
        });
        await (failOutput
          ? expect(exportGraph).rejects.toThrow()
          : expect(exportGraph).resolves.toMatchObject({ schemaVersion: 1 }));

        expect(acquire).toHaveBeenCalled();
        for (const result of acquire.mock.results) {
          if (result.type !== 'return') throw result.value;
          identities.add(result.value.identity.id);
          // Any unreleased process-wide owner would keep this context active.
          expect(() => result.value.assertActive()).toThrow('disposed');
        }
        expect(dispose).toHaveBeenCalledTimes(iteration + 1);
      }
      expect(identities.size).toBe(1);
    },
  );

  it.each(['preflight', 'providers'] as const)(
    'keeps borrowed %s usable across graph exports until caller disposal',
    async (borrowed) => {
      const fixture = await createExportFixture();
      const providers = createAnalysisProviders(fixture.config);
      const preflight = trackDisposable(
        new LiminaPreflightManager({
          config: fixture.config,
          providers,
        }),
      );
      const dispose = vi.spyOn(providers, 'dispose');
      const acquire = vi.spyOn(VueSemanticContextManager.prototype, 'acquire');
      const options = borrowed === 'preflight' ? { preflight } : { providers };

      const first = await runGraphExportImpl(fixture.config, options);
      const context = acquire.mock.results.find(
        (result) => result.type === 'return',
      )?.value;
      expect(context).toBeDefined();
      const workspace = await preflight.ensureWorkspaceValidated();
      await expect(
        runGraphExportImpl(fixture.config, options),
      ).resolves.toEqual(first);
      expect(dispose).not.toHaveBeenCalled();
      expect(preflight.providers).toBe(providers);
      await expect(preflight.ensureWorkspaceValidated()).resolves.toBe(
        workspace,
      );
      for (const result of acquire.mock.results) {
        expect(result.value).toBe(context);
      }
      expect(() => context!.assertActive()).not.toThrow();
      preflight.dispose();
      expect(dispose).toHaveBeenCalledOnce();
      expect(() => context!.assertActive()).toThrow('disposed');
    },
  );

  it('roots vue-tsc at the checker execution scope and resolves only its internal toolchain', async () => {
    const fixture = await createFixture({
      'packages/app/node_modules/vue-tsc/package.json':
        '{"name":"vue-tsc","version":"3.2.4"}\n',
      'packages/app/src/App.vue':
        '<script setup lang="ts">const value = 1</script>\n',
      'packages/app/tsconfig.json': config(),
    });
    const requireFromFixture = createRequire(fixture.path('package.json'));

    expect(() =>
      requireFromFixture.resolve('@vue/language-core/package.json'),
    ).toThrow();
    expect(() =>
      requireFromFixture.resolve('@volar/typescript/package.json'),
    ).toThrow();

    const parsed = parseCheckerProjectConfigForContext({
      configPath: fixture.path('packages', 'app', 'tsconfig.json'),
      context: { checkerPresets: ['vue-tsc'], extensions: [] },
      projectRootDir: fixture.rootDir,
    });

    expect(parsed.vueSemanticIdentity?.toolchain.adapter).toEqual({
      family: 'vue-tsc-3.2',
      kind: 'supported',
    });
    expect(parsed.vueSemanticIdentity?.toolchain.paths.vueTsc).not.toContain(
      toPortablePath(fixture.path('packages', 'app', 'node_modules')),
    );
  });

  it('reports missing and incomplete vue-tsc ownership without installing internals directly', async () => {
    const baseFiles = {
      'src/App.vue': '<script setup lang="ts">export {}</script>\n',
      'tsconfig.json': config(),
    };
    const missing = await createFixture(baseFiles, { linkVueTsc: false });
    const incomplete = await createFixture(
      {
        ...baseFiles,
        'node_modules/vue-tsc/package.json':
          '{"name":"vue-tsc","version":"3.2.4"}\n',
      },
      { linkVueTsc: false },
    );

    expect(() => parseIdentity({ rootDir: missing.rootDir })).toThrow(
      /Missing external checker:[\s\S]*checker: vue-tsc/u,
    );

    let thrown: unknown;
    try {
      parseIdentity({ rootDir: incomplete.rootDir });
    } catch (error) {
      thrown = error;
    }
    expectUnsupportedVueToolchainMessage(thrown);
  });

  it('gates only direct peer versions and reports an incompatible vue-tsc peer tuple as one failure', () => {
    expect(
      resolveVueSemanticAdapter({
        languageCore: '3.2.5',
        typeScript: '6.0.3',
        volarTypeScript: '2.4.31',
        vueTsc: '3.2.4',
      }),
    ).toEqual({ family: 'vue-tsc-3.2', kind: 'supported' });
    expect(
      resolveVueSemanticAdapter({
        languageCore: '3.4.1',
        typeScript: '6.0.3',
        volarTypeScript: '2.4.33',
        vueTsc: '3.4.1',
      }),
    ).toEqual({ family: 'vue-tsc-3.2', kind: 'supported' });
    expect(
      resolveVueSemanticAdapter({
        languageCore: '2.3.0',
        typeScript: '5.9.3',
        volarTypeScript: '2.4.28',
        vueTsc: '2.3.0',
      }),
    ).toEqual({ family: 'vue-tsc-2.2', kind: 'supported' });

    for (const vueTsc of ['3.0.0-alpha.0', '3.1.8', '4.0.0-alpha.0']) {
      expect(
        resolveVueSemanticAdapter({
          languageCore: vueTsc,
          typeScript: '6.0.3',
          volarTypeScript: '2.4.33',
          vueTsc,
        }).kind,
      ).toBe('unsupported');
    }

    const tuple = {
      languageCore: '4.0.0',
      typeScript: '6.0.3',
      volarTypeScript: '2.4.33',
      vueTsc: '4.0.0',
    };

    expect(resolveVueSemanticAdapter(tuple).kind).toBe('unsupported');
    const error = createUnsupportedVueToolchainCompatibilityError({
      checkerExecutionRootDir: '/fixture',
      tuple,
    });
    expectUnsupportedVueToolchainMessage(error);
    expect(String(error)).toContain('vue-tsc 4.0.0');
  });

  it('uses one overlay-aware identity for profiles and Program options', async () => {
    const fixture = await createFixture({
      'src/App.component': '<script setup lang="ts">const value = 1</script>\n',
      'src/Page.md':
        '# Page\n\n<script setup lang="ts">const value = 1</script>\n',
      'src/Widget.html': '<div v-scope="{ value: 1 }"></div>\n',
      'tsconfig.json': config({ target: 'ES2022' }),
    });
    const configPath = fixture.path('tsconfig.json');
    const virtualConfig = config({
      target: 'ES5',
      vueCompilerOptions: {
        extensions: ['.vue', '.component'],
        petiteVueExtensions: ['.html'],
        vitePressExtensions: ['.md'],
      },
    });
    const manager = createManager();
    const identity = parseIdentity({
      rootDir: fixture.rootDir,
      virtualFiles: new Map([[configPath, virtualConfig]]),
    });
    const context = manager.acquire(identity);

    expect(identity.options.target).toBe(
      identity.toolchain.tsModule.ScriptTarget.ES5,
    );
    expect(context.program.getCompilerOptions().target).toBe(
      identity.toolchain.tsModule.ScriptTarget.ES5,
    );
    expect(
      [...identity.profilesByFileName].map(([fileName, profile]) => [
        path.basename(fileName),
        profile,
      ]),
    ).toEqual([
      ['App.component', 'vue-sfc'],
      ['Page.md', 'vitepress-markdown'],
      ['Widget.html', 'petite-vue-html'],
    ]);
    expect(context.languageServiceHost.getProjectVersion?.()).toBe(
      `${identity.generation}:${identity.id}`,
    );
  });

  it('keeps the Vue identity sensitive to edits anywhere in a shared overlay', async () => {
    const fixture = await createFixture({
      'src/App.vue': '<script setup lang="ts">export {}</script>',
      'tsconfig.json': config(),
    });
    const first = fixture.path('first.d.ts');
    const second = fixture.path('second.d.ts');
    const virtualFiles = new Map([
      [first, 'export const a: 1;'],
      [second, 'export const b: 1;'],
    ]);
    const parse = () =>
      parseIdentity({ rootDir: fixture.rootDir, virtualFiles });
    const initial = parse();
    virtualFiles.delete(first);
    virtualFiles.set(first, 'export const a: 1;');
    expect(parse().id).toBe(initial.id);
    virtualFiles.set(first, 'export const a: 2;');
    const changed = parse();
    expect(changed.id).not.toBe(initial.id);
    expect(initial.virtualFiles.get(first)).toBe('export const a: 1;');
    virtualFiles.delete(second);
    virtualFiles.set(fixture.path('third.d.ts'), 'export const b: 1;');
    expect(parse().id).not.toBe(changed.id);
  });

  it('reuses the finalized identity for generated overlays and keeps upstream profile precedence', async () => {
    const fixture = await createFixture({
      'src/App.custom': '<script setup lang="ts">export {}</script>\n',
      'tsconfig.json': config({
        vueCompilerOptions: {
          extensions: ['.vue', '.custom'],
          petiteVueExtensions: ['.custom'],
          vitePressExtensions: ['.custom'],
        },
      }),
    });
    const generatedConfigPath = fixture.path('tsconfig.generated.json');
    const identity = parseIdentity({ rootDir: fixture.rootDir });
    const generatedConfig = `${rawTsconfig(
      { module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES5' },
      { files: [fixture.path('src/App.custom')] },
    )}\n`;
    const parsed = parseCheckerProjectConfigForContext({
      configPath: generatedConfigPath,
      context: {
        checkerPresets: ['vue-tsc'],
        extensions: [],
        vueSemanticIdentity: identity,
      },
      projectRootDir: fixture.rootDir,
      virtualFiles: new Map([[generatedConfigPath, generatedConfig]]),
    });

    expect(
      identity.profilesByFileName.get(fixture.path('src/App.custom')),
    ).toBe('vue-sfc');
    expect(parsed.vueSemanticIdentity).toBe(identity);
    expect(parsed.options.target).toBe(
      identity.toolchain.tsModule.ScriptTarget.ES5,
    );
    expect(identity.options.target).toBe(
      identity.toolchain.tsModule.ScriptTarget.ES2022,
    );
  });

  it.each([
    {
      name: 'missing receipt',
      completed: false,
      noResolve: false,
      supported: false,
    },
    {
      name: 'completed unresolved request',
      completed: true,
      noResolve: false,
      supported: true,
    },
    {
      name: 'independent noResolve absence',
      completed: false,
      noResolve: true,
      supported: true,
    },
  ])('qualifies generated request failure with $name', async (scenario) => {
    const { context, fixture } = await setupVueContext({
      'src/App.vue': '<script lang="tsx">export const view = <div />;</script>',
      'tsconfig.json': rawTsconfig(
        {
          composite: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          jsx: 'react-jsx',
          jsxImportSource: './missing',
          noResolve: scenario.noResolve,
        },
        { files: ['src/App.vue'] },
      ),
    });
    const collect = context.compilerRequests.collect.bind(
      context.compilerRequests,
    );
    vi.spyOn(context.compilerRequests, 'collect').mockImplementation(
      (program, source) =>
        collect(program, source).map((request) => ({
          ...request,
          raw: scenario.completed ? { resolvedModule: undefined } : undefined,
        })),
    );
    const prepared = prepareVueSemanticDependencies({
      context,
      filePath: fixture.path('src/App.vue'),
    });
    expect(prepared.kind).toBe(
      scenario.supported ? 'supported' : 'unsupported',
    );
    if (prepared.kind === 'supported') {
      expect(
        prepared.facts.every(
          (fact) => fact.compilationObligation?.state === 'absent',
        ),
      ).toBe(true);
    } else {
      expect(prepared.reason).toContain('no qualified resolution observation');
    }
  });

  it('maps script src and generic imports while retaining non-producing compiler helpers', async () => {
    const metrics = createTestMetricsRecorder();
    const { context, fixture } = await setupVueContext(
      {
        'src/App.vue': '<script lang="ts" src="./entry.ts"></script>\n',
        'src/Generic.vue': [
          '<script setup lang="ts" generic="T extends import(\'./types\').Thing">',
          'const value = 1',
          '</script>',
          '',
        ].join('\n'),
        'src/entry.ts': 'export default {}\n',
        'src/types.ts': 'export interface Thing { value: string }\n',
        'tsconfig.json': config(),
      },
      metrics,
    );
    const filePath = fixture.path('src/App.vue');
    const prepared = [
      prepareVueSemanticDependencies({ context, filePath }),
      prepareVueSemanticDependencies({
        context,
        filePath: fixture.path('src/Generic.vue'),
      }),
    ];
    expect(prepared.every((result) => result.kind === 'supported')).toBe(true);
    const mappedFacts = prepared.flatMap((result) =>
      strictSourceMapFacts(result).map((fact) => [
        fact.importRecord.filePath,
        fact.importRecord.specifier,
        fact.semanticSpecifier,
        fact.target?.resolvedFileName,
      ]),
    );
    expect(mappedFacts).toEqual([
      [filePath, './entry.js', './entry.js', fixture.path('src/entry.ts')],
      [
        fixture.path('src/Generic.vue'),
        './types',
        './types',
        fixture.path('src/types.ts'),
      ],
    ]);
    const compilerFacts = prepared.flatMap((result) =>
      result.kind === 'supported'
        ? result.facts.filter((fact) => fact.provenance === 'compiler-request')
        : [],
    );
    expect(compilerFacts.length).toBeGreaterThan(0);
    expect(
      compilerFacts.every(
        (fact) => fact.compilationObligation?.state === 'absent',
      ),
    ).toBe(true);
    expect(
      metrics
        .snapshot()
        .filter((metric) => metric.name === 'vue-program-create')
        .reduce((total, metric) => total + metric.count, 0),
    ).toBe(1);
  });

  it('preserves official Vue source projection across ASCII tag boundaries, closing whitespace, CR, and UTF-16 text', async () => {
    const sourceText = [
      '<template>🧭</template>\r',
      '<script setup lang="ts">\r',
      "import first from './first';\r",
      '</script >\r',
      "<scripté>import ignored from './ignored'</scripté>\r",
      '<script lang="ts">\r',
      "import second from './second';\r",
      '</script\r>',
    ].join('');
    const { context, fixture } = await setupVueContext({
      'src/App.vue': sourceText,
      'src/first.ts': 'export default {}\n',
      'src/second.ts': 'export default {}\n',
      'tsconfig.json': config(),
    });
    const prepared = prepareVueSemanticDependencies({
      context,
      filePath: fixture.path('src/App.vue'),
    });

    expect(prepared.kind).toBe('supported');
    const projected = strictSourceMapFacts(prepared).map((fact) => ({
      line: fact.importRecord.line,
      sourceText: sourceText.slice(
        fact.importRecord.locator.sourceStart,
        fact.importRecord.locator.sourceEnd,
      ),
      specifier: fact.semanticSpecifier,
    }));
    expect(projected).toEqual([
      { line: 3, sourceText: "'./first'", specifier: './first' },
      { line: 7, sourceText: "'./second'", specifier: './second' },
    ]);
  });

  it('resolves Vue-to-Vue imports through the checker source projection', async () => {
    const { context, fixture } = await setupVueContext({
      'src/App.vue': [
        '<script setup lang="ts">',
        "import Component from './Component.vue';",
        'void Component;',
        '</script>',
        '',
      ].join('\n'),
      'src/Component.vue': '<script lang="ts">export default {}</script>\n',
      'tsconfig.json': config(),
    });
    const prepared = prepareVueSemanticDependencies({
      context,
      filePath: fixture.path('src/App.vue'),
    });
    expect(prepared.kind).toBe('supported');
    expect(strictSourceMapFacts(prepared)).toMatchObject([
      {
        target: {
          resolvedBy: 'checker-source',
          resolvedFileName: fixture.path('src/Component.vue'),
        },
      },
    ]);
  });

  it('reuses successful input text while retaining Vue projection and empty scripts', async () => {
    const { context, fixture } = await setupVueContext({
      'src/App.vue':
        '<script setup lang="ts">import { value } from "./dep"</script><template>{{ value }}</template>',
      'src/dep.ts': 'export const value = "ready";',
      'src/globals.d.ts': 'declare const ambient: string;',
      'src/empty.ts': '',
      'tsconfig.json': config(),
    });
    const reader = vi.spyOn(context.sys, 'readFile');
    for (const name of ['App.vue', 'dep.ts', 'globals.d.ts', 'empty.ts']) {
      const file = fixture.path('src', name);
      const first = context.language.scripts.get(file);
      expect(first).toBeDefined();
      expect(context.language.scripts.get(file)?.snapshot).toBe(
        first?.snapshot,
      );
      expect(reader.mock.calls.filter(([id]) => id === file)).toHaveLength(1);
    }
    const appPath = fixture.path('src/App.vue');
    const projected = context.languageServiceHost.getScriptSnapshot(appPath);
    expect(projected?.getText(0, projected.getLength())).toContain('./dep');
    expect(context.language.scripts.get(appPath)?.generated).toBeDefined();
    expect(
      context.language.scripts
        .get(fixture.path('src/empty.ts'))
        ?.snapshot?.getLength(),
    ).toBe(0);
  });

  it('retries missing and throwing reads without converting them into cached text', async () => {
    const { context, fixture } = await setupVueContext({
      'src/App.vue': '<script setup lang="ts">export {}</script>',
      'src/dep.ts': 'export const value = 1;',
      'tsconfig.json': config(),
    });
    const reader = vi.spyOn(context.sys, 'readFile');
    const missing = fixture.path('src/missing.ts');
    expect(context.language.scripts.get(missing)).toBeUndefined();
    expect(context.language.scripts.get(missing)).toBeUndefined();
    expect(reader.mock.calls.filter(([id]) => id === missing)).toHaveLength(2);
    const error = new Error('read failed');
    reader.mockImplementationOnce(() => {
      throw error;
    });
    const dependencyPath = fixture.path('src/dep.ts');
    expect(() => context.language.scripts.get(dependencyPath)).toThrow(error);
    expect(
      context.language.scripts.get(dependencyPath)?.snapshot?.getText(0, 6),
    ).toBe('export');
  });

  it('retains shared text until the last owner releases and then rereads an equal identity', async () => {
    const fixture = await createFixture({
      'src/App.vue': '<script setup lang="ts">const value = "before"</script>',
      'tsconfig.json': config(),
    });
    const firstManager = createManager();
    const secondManager = createManager();
    const nextManager = createManager();
    const identity = parseIdentity({ rootDir: fixture.rootDir });
    const first = firstManager.acquire(identity);
    const file = fixture.path('src/App.vue');
    const snapshot = first.language.scripts.get(file)?.snapshot;
    expect(snapshot).toBeDefined();
    expect(secondManager.acquire(identity)).toBe(first);
    firstManager.dispose();
    expect(first.language.scripts.get(file)?.snapshot).toBe(snapshot);
    secondManager.dispose();
    expect(() => first.assertActive()).toThrow('disposed');
    await writeText(
      file,
      '<script setup lang="ts">const value = "after"</script>',
    );
    const nextIdentity = parseIdentity({ rootDir: fixture.rootDir });
    expect(nextIdentity.id).toBe(identity.id);
    const next = nextManager.acquire(nextIdentity);
    expect(next).not.toBe(first);
    const updated = next.language.scripts.get(file)?.snapshot;
    expect(updated?.getText(0, updated.getLength())).toContain('"after"');
  });

  it('reuses one identity and disposes on project switches', async () => {
    const {
      context: first,
      identity,
      manager,
    } = await setupVueContext({
      'src/App.vue': '<script setup lang="ts">import \'./dep\'</script>\n',
      'src/dep.ts': 'export {}\n',
      'tsconfig.json': config(),
    });
    expect(manager.acquire(identity)).toBe(first);
    const second = manager.acquire(nextIdentity(identity, 'next'));
    expect(second).not.toBe(first);
    expect(() => first.assertActive()).toThrow('disposed');
    manager.release(second.identity);
    expect(() => second.assertActive()).toThrow('disposed');
  });

  it('keeps one process-wide heavy context across independent managers', async () => {
    const {
      context: first,
      identity,
      manager: firstManager,
    } = await setupVueContext({
      'src/App.vue': '<script setup lang="ts">export {}</script>\n',
      'tsconfig.json': config(),
    });
    const secondManager = createManager();
    expect(secondManager.acquire(identity)).toBe(first);

    const switched = secondManager.acquire(
      nextIdentity(identity, 'other-manager'),
    );
    expect(() => first.assertActive()).toThrow('disposed');

    firstManager.dispose();
    expect(() => switched.assertActive()).not.toThrow();
    secondManager.dispose();
    expect(() => switched.assertActive()).toThrow('disposed');
  });

  it('marks caller environment accessed for Vue plugins even when the initial caller matches the daemon', () => {
    const configPath = toPortablePath(path.resolve('virtual-tsconfig.json'));
    const system = createVueOverlaySystem({
      observeConfigReads: true,
      tsModule: ts,
      virtualFiles: new Map([
        [
          configPath,
          JSON.stringify({ vueCompilerOptions: { plugins: ['./plugin.cjs'] } }),
        ],
      ]),
    });
    const tracker = { accessed: false };
    withCallerEnvironmentTracker(tracker, () => {
      expect(system.readFile(configPath)).toBeDefined();
    });
    expect(tracker.accessed).toBe(true);
  });

  it('retains distinct Vue projects concurrently in the process-wide LRU while sharing default-lib ASTs', async () => {
    const tsconfig = rawTsconfig(
      {
        allowArbitraryExtensions: true,
        lib: ['es5'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        target: 'ES2022',
      },
      { include: ['src/**/*'] },
    );
    const firstFixture = await createFixture({
      'src/App.vue': '<script setup lang="ts">export const a = 1;</script>\n',
      'tsconfig.json': tsconfig,
    });
    const secondFixture = await createFixture({
      'src/App.vue': '<script setup lang="ts">export const b = 2;</script>\n',
      'tsconfig.json': tsconfig,
    });
    const manager = createManager();
    const firstIdentity = parseIdentity({ rootDir: firstFixture.rootDir });
    const secondIdentity = parseIdentity({ rootDir: secondFixture.rootDir });
    const first = manager.acquire(firstIdentity);
    const second = manager.acquire(secondIdentity);

    expect(first).not.toBe(second);
    expect(() => first.assertActive()).not.toThrow();
    expect(() => second.assertActive()).not.toThrow();
    expect(manager.acquire(firstIdentity)).toBe(first);
    expect(manager.acquire(secondIdentity)).toBe(second);

    const firstLibrary = first.program
      .getSourceFiles()
      .find((sourceFile) => sourceFile.fileName.endsWith('/lib.es5.d.ts'));
    const secondLibrary = second.program
      .getSourceFiles()
      .find((sourceFile) => sourceFile.fileName.endsWith('/lib.es5.d.ts'));
    expect(firstLibrary).toBeDefined();
    expect(secondLibrary).toBe(firstLibrary);

    manager.release(firstIdentity);
    expect(() => first.assertActive()).toThrow('disposed');
    expect(() => second.assertActive()).not.toThrow();
    manager.dispose();
    expect(() => second.assertActive()).toThrow('disposed');
  });

  it('memoizes Vue toolchain discovery while notifying observers and returning isolated copies', async () => {
    const fixture = await createFixture({
      'tsconfig.json': config(),
    });
    const observedScopes: string[] = [];
    const unsubscribe = subscribeToolchainResolved((observation) => {
      observedScopes.push(observation.scopeDir);
    });
    try {
      const first = resolveVueSemanticToolchain(
        `${fixture.rootDir}${path.sep}.`,
      );
      const second = resolveVueSemanticToolchain(
        `${fixture.rootDir}${path.sep}`,
      );
      expect(second).not.toBe(first);
      expect(second.tsModule).toBe(first.tsModule);
      expect(second.paths).toEqual(first.paths);
      expect(observedScopes).toEqual([
        toPortablePath(fixture.rootDir),
        toPortablePath(fixture.rootDir),
      ]);
    } finally {
      unsubscribe();
    }
  });
});
