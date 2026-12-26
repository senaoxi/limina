import type { GraphConfig } from '#config/runner';
import { readAnalysisFileDigest } from '#utils/analysis-input';
import { workflowMode } from '#utils/workflow-mode';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  appendFile,
  cp,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createCheckerFailureIssues } from '../commands/checker-failure-issues';
import { loadConfig } from '../config/loader';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { EpochInputReplay } from '../core/analysis-cache/epoch-inputs';
import { assessCompilationPrerequisites } from '../core/build-graph/analysis-admission';
import { registerRemoteCompletenessVerifier } from '../core/build-graph/candidate-completeness-seal';
import { sourceCompletenessSeal } from '../core/build-graph/source-completeness-seal';
import { generatedVueExecutionInputs } from '../core/build-graph/vue-execution-receipt';
import { SelectedExecutionInputs } from '../daemon/selected-execution-inputs';
import { identifier } from '../domain/shared/identifiers';
import { LiminaPreflightManager } from '../preflight/manager';
import { ExecutionAdmission } from '../typecheck/admission/execution-admission';
import { ExecutionInputValidation } from '../typecheck/admission/input-validation';
import type { ExecutionPermit } from '../typecheck/admission/types';
import { executeCheckerBuildTargets } from '../typecheck/checker/build-execution';
import { ensureBuilt } from '../typecheck/checker/build-runner';
import { executeAuthorizedTypecheck } from '../typecheck/checker/typecheck-execution';
import {
  createCheckerTarget,
  createDefaultRunner,
  createFrameworkCheckerTargets,
} from '../typecheck/targets';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const moduleRequire = createRequire(import.meta.url);
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

type ManagedFixture = Awaited<ReturnType<typeof createSemanticRepairFixture>>;
type PreflightConfig = ConstructorParameters<
  typeof LiminaPreflightManager
>[0]['config'];

async function createManagedFixture(files: Record<string, string>) {
  const fixture = await createSemanticRepairFixture(files);
  cleanups.push(() => fixture.cleanup());
  return fixture;
}

function createPreflight(config: PreflightConfig): LiminaPreflightManager {
  const preflight = new LiminaPreflightManager({ config });
  cleanups.push(() => preflight.dispose());
  return preflight;
}

function createGovernancePreflight(
  fixture: ManagedFixture,
  options: Omit<
    Parameters<typeof withFixtureGovernanceRoot>[0],
    'rootDir' | 'configPath'
  >,
): LiminaPreflightManager {
  return createPreflight(
    withFixtureGovernanceRoot({
      rootDir: fixture.root,
      configPath: fixture.path('limina.config.mjs'),
      ...options,
    }),
  );
}

async function linkInstalledPackages(
  fixture: ManagedFixture,
  packages: readonly (string | readonly [string, string])[],
  options: { directory?: string; resolveFrom?: NodeRequire } = {},
): Promise<void> {
  const baseDirectory = options.directory ?? 'node_modules';
  const resolver = options.resolveFrom ?? moduleRequire;
  for (const entry of packages) {
    const [linkName, installedName] =
      typeof entry === 'string' ? [entry, entry] : entry;
    const target = fixture.path(`${baseDirectory}/${linkName}`);
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(
      path.dirname(resolver.resolve(`${installedName}/package.json`)),
      target,
      'junction',
    );
  }
}

function createAuthorizedTypecheckCounter(
  admission: ExecutionAdmission,
  target: ReturnType<typeof createCheckerTarget>,
) {
  let starts = 0;
  const run = (currentAdmission = admission) =>
    executeAuthorizedTypecheck({ admission: currentAdmission }, target, () => {
      starts++;
      return { configPath: target.configPath, status: 0 };
    });
  return { run, starts: () => starts };
}

async function prepareBuildTarget(
  fixture: ManagedFixture,
  preflight: LiminaPreflightManager,
  options: {
    checkerName?: string;
    mode: 'entry' | 'source' | 'output';
    sourceConfig?: string;
  },
) {
  const { graph } = await preflight.ensureGeneratedArtifactsMaterialized();
  const checkerName = options.checkerName ?? graph.checkers[0]!.name;
  const checker = graph.checkers.find((item) => item.name === checkerName)!;
  const sourceConfigPath = options.sourceConfig
    ? fixture.path(options.sourceConfig)
    : undefined;
  const configPath =
    options.mode === 'entry'
      ? graph.checkerEntries.get(checkerName)!
      : options.mode === 'output'
        ? graph.configToOutputBuild.get(checkerName)!.get(sourceConfigPath!)!
            .path
        : graph.sourceToBuild.get(checkerName)!.get(sourceConfigPath!)!.path;
  const target = createCheckerTarget({
    checker,
    configPath,
    executionKind: 'build',
    projectRootDir: fixture.root,
    ...(options.mode !== 'entry' &&
      sourceConfigPath !== undefined && { sourceConfigPath }),
  });
  const admission = new ExecutionAdmission(preflight, graph, [target]);
  const counter = createAuthorizedTypecheckCounter(admission, target);
  return { graph, target, admission, counter };
}

function declarationAdmissionFiles(name: string): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name, private: true }),
    'limina.config.mjs': 'export default {};',
    'tsconfig.json':
      '{"files":[],"references":[{"path":"./tsconfig.a.json"},{"path":"./tsconfig.b.json"}]}',
    'tsconfig.a.json':
      '{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler","types":[]},"files":["a.ts"]}',
    'tsconfig.b.json': '{"compilerOptions":{"types":[]},"files":["b.d.ts"]}',
    'a.ts': 'import type { B } from "./b"; export type A = B;',
    'b.d.ts': 'export interface B { value: string }',
  };
}

const bundlerNoEmitTsconfig =
  '{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler","noEmit":true,"types":[]},"files":["value.ts"]}';

async function frameworkInputFixture(hasConfig: boolean) {
  const fixture = await createManagedFixture({
    'package.json':
      '{"name":"framework-inputs","private":true,"type":"module"}',
    'pnpm-workspace.yaml': 'packages:\n - a\n - b\n - c\n - d\n',
    'limina.config.mjs': 'export default {};',
    'a/package.json':
      '{"name":"a","private":true,"type":"module","devDependencies":{"svelte":"4.0.0","svelte-check":"4.0.0"}}',
    'a/tsconfig.json': JSON.stringify({
      compilerOptions: {
        noEmit: true,
        module: 'ESNext',
        moduleResolution: 'bundler',
        target: 'ES2023',
        strict: true,
        skipLibCheck: true,
        types: [],
      },
      include: ['**/*'],
    }),
    'a/App.svelte':
      '<script lang="ts">import {value} from "../b/value.js"; const n:number=value;</script><p>{n}</p>',
    'b/value.ts': 'export { value } from "../c/value.js";',
    'b/tsconfig.json': bundlerNoEmitTsconfig,
    'c/tsconfig.json': bundlerNoEmitTsconfig,
    'd/tsconfig.json': bundlerNoEmitTsconfig,
    'c/value.ts': 'export const value=1;',
    'd/value.ts': 'export const unrelated=1;',
    'settings.cjs': 'module.exports = {compilerOptions:{dev:true}};',
    ...(hasConfig && {
      'a/svelte.config.cjs': 'module.exports = require("../settings.cjs");',
    }),
  });
  await linkInstalledPackages(
    fixture,
    [
      ['svelte', 'svelte-v4-min'],
      ['svelte-check', 'svelte-check-v4-min'],
      ['svelte2tsx', 'svelte2tsx'],
      ['typescript', 'typescript'],
    ],
    { directory: 'a/node_modules' },
  );
  const preflight = createGovernancePreflight(fixture, {
    cache: false,
    regions: {
      checkers: {
        'svelte-check': { include: ['a/tsconfig.json'] },
        tsc: {
          include: ['b/tsconfig.json', 'c/tsconfig.json', 'd/tsconfig.json'],
        },
      },
    },
  });
  return { fixture, preflight };
}

async function prepareFrameworkTarget(hasConfig: boolean) {
  const { fixture, preflight } = await frameworkInputFixture(hasConfig);
  const { graph } = await preflight.ensureGeneratedArtifactsMaterialized();
  const targets = createFrameworkCheckerTargets({
    generatedGraph: graph,
    workspaceRootDir: fixture.root,
  });
  const target = targets[0]!;
  const admission = new ExecutionAdmission(preflight, graph, targets);
  return { fixture, preflight, graph, targets, target, admission };
}

it.runIf(workflowMode() === 'active')(
  'requires the issued framework receipt for admission and launch',
  async () => {
    const { fixture, graph, target, admission } =
      await prepareFrameworkTarget(false);
    const analysis = graph.dependencyAnalysis!;
    const candidate = analysis.candidate!;
    const scope = new Set(candidate.configPaths);
    const source = fixture.path('a/tsconfig.json');
    const receipts = sourceCompletenessSeal(analysis)!.framework;
    const original = receipts.get(source)!;
    expect(original).toBeDefined();
    const launch = () =>
      admission.withAuthorizedTarget(target, 'launch', () =>
        Promise.resolve('started'),
      );
    for (const replacement of [
      undefined,
      { ...original },
      { ...original, digest: '' },
    ]) {
      if (replacement === undefined)
        Map.prototype.delete.call(receipts, source);
      else Map.prototype.set.call(receipts, source, replacement);
      expect(
        assessCompilationPrerequisites(analysis, candidate, scope).unknown
          .length,
      ).toBeGreaterThan(0);
      await expect(launch()).resolves.toMatchObject({
        state: 'refused',
        rejection: { decision: 'unavailable' },
      });
    }
    Map.prototype.set.call(receipts, source, original);
    await expect(launch()).resolves.toMatchObject({ state: 'executed' });
  },
);

it.each(['transitive', 'unrelated', 'new-config', 'config-import'])(
  'binds framework execution to consumed inputs (%s)',
  async (change) => {
    const { fixture, targets, target, admission } =
      await prepareFrameworkTarget(change === 'config-import');
    expect(targets).toHaveLength(1);
    const counter = createAuthorizedTypecheckCounter(admission, target);
    const initial = await counter.run();
    expect(initial.status, JSON.stringify(initial)).toBe(0);
    const file =
      change === 'config-import'
        ? 'settings.cjs'
        : change === 'new-config'
          ? 'a/svelte.config.mjs'
          : change === 'transitive'
            ? 'c/value.ts'
            : 'd/value.ts';
    await writeFile(
      fixture.path(file),
      /\.[cm]js$/u.test(file)
        ? 'module.exports = {};'
        : 'export const value="changed";',
    );
    const result = await counter.run();
    expect(counter.starts()).toBe(change === 'unrelated' ? 2 : 1);
    expect(result.status).toBe(
      change === 'unrelated' ? 0 : 'admission-rejected',
    );
  },
);

// A real Node loader and two framework generations can exceed 30s on Windows.
it('retains live CommonJS configuration proof through managed refresh in Node', async () => {
  const { fixture } = await frameworkInputFixture(true);
  const moduleURL = (file: string) =>
    JSON.stringify(new URL(`../${file}.ts`, import.meta.url).href);
  const output = execFileSync(
    process.execPath,
    [
      '--import',
      pathToFileURL(moduleRequire.resolve('tsx')).href,
      '--input-type=module',
      '--eval',
      `
import { writeFile } from 'node:fs/promises';
import { LiminaPreflightManager } from ${moduleURL('preflight/manager')};
import { createFrameworkCheckerTargets } from ${moduleURL('typecheck/targets')};
import { ExecutionAdmission } from ${moduleURL('typecheck/admission/execution-admission')};
import { executeAuthorizedTypecheck } from ${moduleURL('typecheck/checker/typecheck-execution')};
import { withFixtureGovernanceRoot } from ${moduleURL('__tests__/helpers/governance-root')};
const root = ${JSON.stringify(fixture.root)};
const config = withFixtureGovernanceRoot({rootDir: root, configPath: root + '/limina.config.mjs', cache: false, regions: {checkers: {'svelte-check': {include: ['a/tsconfig.json']}}}});
const manager = new LiminaPreflightManager({config: config});
let starts = 0;
async function execute(graph) {
  const targets = createFrameworkCheckerTargets({generatedGraph: graph, workspaceRootDir: root});
  const admission = new ExecutionAdmission(manager, graph, targets);
  return executeAuthorizedTypecheck({admission: admission}, targets[0], () => {
    starts++;
    return {configPath: targets[0].configPath, status: 0};
  });
}
try {
  await manager.ensureGeneratedArtifactsMaterialized();
  const refreshed = (await manager.refreshAfterManagedOutputs()).graph;
  const afterRefresh = await execute(refreshed);
  await writeFile(root + '/settings.cjs', 'module.exports = {compilerOptions:{dev:false}};');
  const changed = await execute(refreshed);
console.log(JSON.stringify({statuses: [afterRefresh.status, changed.status], starts, afterRefresh}));
} finally { manager.dispose(); }
`,
    ],
    { encoding: 'utf8' },
  );
  const lastLine = output.trim().split('\n').at(-1)!;
  const { afterRefresh, ...result } = JSON.parse(lastLine);
  expect(result, JSON.stringify(afterRefresh)).toEqual({
    statuses: [0, 'admission-rejected'],
    starts: 1,
  });
});

it.runIf(workflowMode() === 'active')(
  'retains frozen Svelte producer manifest bytes across repeated managed refresh without caching',
  async () => {
    const { fixture, preflight: seed } = await frameworkInputFixture(false);
    const config = withFixtureGovernanceRoot({
      ...seed.config,
      regions: {
        checkers: { 'svelte-check': { include: ['a/tsconfig.json'] } },
      },
    });
    const initial = createPreflight(config);
    const preflight = createPreflight(config);
    await initial.ensureGeneratedArtifactsMaterialized();
    initial.dispose();
    const manifest = fixture.path('.limina/manifest.json');
    const saved = `${await readFile(manifest, 'utf8')}\n`;
    await writeFile(manifest, saved);
    const built = await ensureBuilt({
      config,
      cwd: fixture.root,
      preflight,
      runner: createDefaultRunner({ stdio: 'ignore' }),
    });
    expect(built.hasValidReceipt).toBe(true);
    if (!built.hasValidReceipt) throw new Error('Producer did not build.');
    await preflight.prepareConsumerPhase(built.receipt);
    await preflight.ensureGeneratedArtifactsMaterialized();
    expect(await readFile(manifest, 'utf8')).not.toBe(saved);
    for (let refresh = 0; refresh < 2; refresh++) {
      const { graph } = await preflight.refreshAfterManagedOutputs();
      const view = graph.governedSources
        .get('svelte-check')
        ?.get(fixture.path('a/tsconfig.json'))
        ?.svelteSemanticProject?.virtualFiles;
      expect(view?.get(manifest)).toBe(saved);
    }
  },
);

it.each([
  { cacheMode: 'disabled', change: 'content' },
  { cacheMode: 'cold', change: 'content' },
  { cacheMode: 'disabled', change: 'binding' },
  { cacheMode: 'cold', change: 'binding' },
])(
  'rejects Vue declaration $change drift with $cacheMode caching',
  async ({ cacheMode, change }) => {
    const fixture = await createManagedFixture({
      'package.json': '{"name":"vue-inputs","private":true,"type":"module"}',
      'pnpm-workspace.yaml': 'packages:\n - a\n - b\n - d\n',
      'limina.config.mjs': `export default ${JSON.stringify({
        cache: cacheMode !== 'disabled',
        regions: { checkers: { 'vue-tsc': { include: ['a/tsconfig.json'] } } },
      })};`,
      'a/package.json': '{"name":"a","private":true,"type":"module"}',
      'a/tsconfig.json':
        '{"compilerOptions":{"module":"NodeNext","types":[],"strict":true},"files":["index.ts"]}',
      'a/index.ts':
        'import {value} from "../b/dist/index.js"; export const a:number=value;',
      'b/content/index.d.ts': 'export declare const value:number;',
      'd/unrelated.ts': 'export const unrelated=1;',
    });
    for (const alias of ['first', 'second'])
      await symlink(
        fixture.path('b/content'),
        fixture.path(`b/${alias}`),
        'junction',
      );
    await symlink(fixture.path('b/first'), fixture.path('b/dist'), 'junction');
    await linkInstalledPackages(fixture, ['vue-tsc', 'typescript']);
    const config = await loadConfig({
      configPath: fixture.path('limina.config.mjs'),
    });
    const preflight = createPreflight(config);
    const { counter } = await prepareBuildTarget(fixture, preflight, {
      checkerName: 'vue-tsc',
      mode: 'entry',
    });
    await writeFile(
      fixture.path('d/unrelated.ts'),
      'export const unrelated=2;',
    );
    const initial = await counter.run();
    expect(initial.status, JSON.stringify(initial)).toBe(0);
    if (change === 'content') {
      await writeFile(
        fixture.path('b/content/index.d.ts'),
        'export declare const value:string;',
      );
    } else {
      // The canonical file and its bytes stay equal; only the ancestor's
      // physical binding changes after collection and the first admission.
      await rm(fixture.path('b/dist'));
      await symlink(
        fixture.path('b/second'),
        fixture.path('b/dist'),
        'junction',
      );
    }
    expect((await counter.run()).status).toBe('admission-rejected');
    expect(counter.starts()).toBe(1);
  },
);

const pluginManifest = 'node_modules/options/package.json';
it.each([
  { relation: 'import', changed: 'plugin.cjs', leaf: 'declaration' },
  { relation: 'implicit', changed: 'plugin.cjs', leaf: 'declaration' },
  { relation: 'implicit', changed: 'plugin-options.cjs', leaf: 'declaration' },
  { relation: 'implicit', changed: pluginManifest, leaf: 'declaration' },
  { relation: 'implicit', changed: 'plugin-options.cjs', leaf: 'output' },
  {
    relation: 'sfc-import',
    changed: 'plugin-options.cjs',
    leaf: 'declaration',
  },
])(
  'revokes Vue $leaf execution after $changed changes with $relation coloring',
  async ({ relation, changed, leaf }) => {
    const hasLazyPlugin = relation === 'sfc-import';
    const baseCompilerOptions = {
      module: 'ESNext',
      moduleResolution: 'Bundler',
      noLib: true,
      types: [],
    };
    const fixture = await createManagedFixture({
      'package.json':
        '{"name":"candidate-inputs","private":true,"type":"module"}',
      'pnpm-workspace.yaml': 'packages:\n - a\n - b\n',
      'limina.config.mjs': 'export default {};',
      'a/tsconfig.json': JSON.stringify({
        compilerOptions: baseCompilerOptions,
        include: ['*.ts', hasLazyPlugin ? '*.vue' : '*.astro'],
        vueCompilerOptions: { plugins: ['./plugin.cjs'] },
        liminaOptions: {
          ...(relation === 'implicit' && {
            implicitRefs: [{ path: '../b', reason: 'build prerequisite' }],
          }),
          ...(leaf === 'output' && {
            outputs: { rootDir: '.', outDir: './dist' },
          }),
        },
      }),
      'a/index.ts':
        relation === 'implicit'
          ? 'export const value = 1;'
          : 'export { value } from "../b/value.js";',
      'a/plugin.cjs': hasLazyPlugin
        ? "module.exports = () => ({version: 2.2, order: -100, parseSFC() { require('./plugin-options.cjs'); }});"
        : "const options = require('./plugin-options.cjs'); module.exports = () => options;",
      ...(hasLazyPlugin && {
        'a/App.vue': '<template>Consumer</template>',
      }),
      'a/plugin-options.cjs':
        changed === pluginManifest
          ? "module.exports = require('./load.mjs').default;"
          : 'module.exports = {version: 2.2};',
      ...(changed === pluginManifest && {
        'a/load.mjs': "export { default } from 'options';",
        [`a/${pluginManifest}`]: JSON.stringify({
          exports: { import: './before.mjs', require: './after.mjs' },
        }),
        'a/node_modules/options/before.mjs': 'export default {version: 2.2};',
        'a/node_modules/options/after.mjs': 'export default {version: 2.2};',
      }),
      'b/tsconfig.json': JSON.stringify({
        compilerOptions: baseCompilerOptions,
        include: ['*.ts', '*.vue'],
        ...(leaf === 'output' && {
          liminaOptions: { outputs: { rootDir: '.', outDir: './dist' } },
        }),
      }),
      'b/value.ts': 'export const value = 1;',
      'b/Widget.vue': '<template>Provider</template>',
    });
    await linkInstalledPackages(fixture, ['vue-tsc', 'typescript']);
    const preflight = createGovernancePreflight(fixture, {
      cache: false,
      regions: { checkers: { auto: {} } },
    });
    const { graph, counter } = await prepareBuildTarget(fixture, preflight, {
      checkerName: 'vue-tsc',
      mode: leaf === 'output' ? 'output' : 'entry',
      ...(leaf === 'output' && { sourceConfig: 'a/tsconfig.json' }),
    });
    expect(
      graph.ownershipPlan.typeConfigs.get(fixture.path('a/tsconfig.json')),
    ).toMatchObject({
      frozenSemanticAuthority: {
        family: hasLazyPlugin ? 'vue' : 'typescript',
      },
      finalOwner: 'vue-tsc',
    });
    const initial = await counter.run();
    expect(initial.status, JSON.stringify(initial)).toBe(0);
    if (changed === pluginManifest) {
      await writeFile(
        fixture.path(`a/${changed}`),
        JSON.stringify({
          exports: { import: './after.mjs', require: './after.mjs' },
        }),
      );
    } else {
      await appendFile(fixture.path(`a/${changed}`), '\n');
    }
    expect((await counter.run()).status).toBe('admission-rejected');
    expect(counter.starts()).toBe(1);
  },
);

it.each(['b', 'c'])(
  'matches a legal cross-Checker rule target independently (%s)',
  async (denied) => {
    const files: Record<string, string> = {
      'package.json':
        '{"name":"cross-checker-rule","private":true,"type":"module"}',
      'pnpm-workspace.yaml': 'packages:\n - .\n',
      'limina.config.mjs': 'export default {};',
    };
    for (const name of ['a', 'b', 'c']) {
      files[`${name}/tsconfig.json`] = JSON.stringify({
        compilerOptions: { module: 'NodeNext', types: [], noEmit: true },
        files: ['index.ts'],
      });
      files[`${name}/index.ts`] =
        name === 'a'
          ? 'import {b} from "../b/index.js"; export const a=b;'
          : `export const ${name}=1;`;
    }
    const fixture = await createManagedFixture(files);
    await linkInstalledPackages(fixture, ['vue-tsc']);
    const preflight = createGovernancePreflight(fixture, {
      regions: {
        checkers: {
          tsc: { include: ['a/tsconfig.json', 'b/tsconfig.json'] },
          'vue-tsc': { include: ['c/tsconfig.json'] },
        },
      },
      graph: {
        rules: [
          {
            from: 'a/tsconfig.json',
            deny: {
              refs: [
                { path: `${denied}/tsconfig.json`, reason: 'targeted policy' },
              ],
            },
          },
        ],
      },
    });
    const { target, admission } = await prepareBuildTarget(fixture, preflight, {
      checkerName: 'tsc',
      mode: 'source',
      sourceConfig: 'a/tsconfig.json',
    });
    const result = await admission.withAuthorizedTarget(
      target,
      'launch',
      async () => true,
    );
    expect(result.state).toBe(denied === 'b' ? 'refused' : 'executed');
    if (result.state === 'refused')
      expect(result.rejection.decision).toBe('denied');
  },
);

async function createAdmissionScopeFixture(
  isImplicit: boolean,
  isLabeled = true,
  isTransitive = false,
  extraRules: GraphConfig['rules'] = [],
) {
  const options = { module: 'NodeNext', types: [], noEmit: true };
  const files = Object.fromEntries(
    ['a', 'b', 'c', 'd'].map((name) => [
      `tsconfig.${name}.json`,
      JSON.stringify({
        compilerOptions: options,
        files: [`${name}.ts`],
        ...(name === 'a' &&
          isImplicit && {
            liminaOptions: {
              implicitRefs: [
                { path: './tsconfig.b.json', reason: 'dynamic use' },
              ],
            },
          }),
        ...(name === 'b' &&
          isTransitive && {
            liminaOptions: {
              implicitRefs: [
                { path: './tsconfig.c.json', reason: 'transitive dynamic use' },
              ],
            },
          }),
      }),
    ]),
  );
  const fixture = await createManagedFixture({
    ...files,
    'package.json': JSON.stringify({
      name: 'admission-scope',
      type: 'module',
      private: true,
    }),
    'pnpm-workspace.yaml': 'packages:\n  - .\n',
    'limina.config.mjs': 'export default {};',
    'tsconfig.json': JSON.stringify({
      files: [],
      references: ['a', 'b', 'c', 'd'].map((name) => ({
        path: `./tsconfig.${name}.json`,
      })),
    }),
    'a.ts': isImplicit
      ? 'export const a = 1;'
      : 'import { b } from "./b.js"; export const a = b;',
    'b.ts': 'export const b = 1;',
    'c.ts': 'export const c = 1;',
    'd.ts': 'export const d = 1;',
  });
  const config = withFixtureGovernanceRoot({
    rootDir: fixture.root,
    configPath: fixture.path('limina.config.mjs'),
    regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
    graph: {
      rules: [
        ...(isTransitive
          ? [
              {
                from: 'tsconfig.b.json',
                deny: {
                  refs: [
                    { path: 'tsconfig.c.json', reason: 'transitive denial' },
                  ],
                },
              },
            ]
          : []),
        ...(isLabeled
          ? [
              {
                from: 'tsconfig.a.json',
                deny: {
                  refs: [
                    { path: 'tsconfig.b.json', reason: 'private provider' },
                  ],
                },
              },
            ]
          : []),
        ...extraRules,
      ],
    },
  });
  const preflight = createPreflight(config);
  const { graph } = await preflight.ensureGeneratedArtifactsMaterialized();
  const checker = graph.checkers.find((item) => item.name === 'tsc')!;
  const targets = ['a', 'd'].map((name) => {
    const sourceConfigPath = fixture.path(`tsconfig.${name}.json`);
    return createCheckerTarget({
      checker,
      configPath: graph.sourceToBuild.get('tsc')!.get(sourceConfigPath)!.path,
      executionKind: 'build',
      projectRootDir: fixture.root,
      sourceConfigPath,
    });
  });
  const started: string[] = [];
  return { fixture, config, preflight, graph, targets, started };
}

type AdmissionScopeInput = Awaited<
  ReturnType<typeof createAdmissionScopeFixture>
>;

async function executeAdmissionScope(input: AdmissionScopeInput) {
  const workspaceContext = await input.preflight.ensureWorkspaceValidated();
  return executeCheckerBuildTargets({
    allCheckers: input.graph.checkers,
    config: input.config,
    flowDepth: 0,
    generatedGraph: input.graph,
    label: 'admission test',
    preflight: input.preflight,
    projectRootDir: input.fixture.root,
    targets: input.targets,
    watch: undefined,
    workspaceContext,
    runnerOptions: {
      config: input.config,
      report: { defer: true },
      runner: (target) => {
        input.started.push(target.sourceConfigPath!);
        return { configPath: target.configPath, status: 0 };
      },
    },
  });
}

function buildAdmissionFailureIssues(
  input: AdmissionScopeInput,
  result: Awaited<ReturnType<typeof executeAdmissionScope>>,
  fix: string,
  shouldHideExecutionDetails?: boolean,
) {
  return createCheckerFailureIssues({
    failedTargets: result.failedTargets,
    failureKind: result.failureKind,
    fallbackReason: 'not executed',
    fix,
    ...(shouldHideExecutionDetails !== undefined && {
      hideExecutionDetails: shouldHideExecutionDetails,
    }),
    projectRootDir: input.fixture.root,
    task: 'checker:build',
    title: 'Admission rejected',
  });
}

function expectRejectedTarget(
  input: AdmissionScopeInput,
  result: Awaited<ReturnType<typeof executeAdmissionScope>>,
  decision: 'denied' | 'unavailable',
  stage?: string,
): void {
  expect(result.targetOutcomes).toContainEqual(
    expect.objectContaining({
      id: input.targets[0]!.id,
      status: 'admission-rejected',
      decision,
      ...(stage !== undefined && { stage }),
    }),
  );
}

describe('managed execution admission', () => {
  it
    .runIf(workflowMode() === 'active')
    .each([
      'stable',
      'mutation',
      'launch',
      'conflict',
      'missing',
      'incomplete',
      'stale',
      'truncated',
    ])(
    'checks one remote closure per effect and catches in-flight changes (%s)',
    async (change) => {
      const input = await createAdmissionScopeFixture(false, false);
      const target = input.targets[1]!;
      const config = input.graph.sourceToDts
        .get('tsc')!
        .get(target.sourceConfigPath!)!;
      const { compilerOptions } = JSON.parse(
        input.graph.generatedFiles.get(config)!,
      );
      const info = path.resolve(
        path.dirname(config),
        compilerOptions.tsBuildInfoFile,
      );
      await mkdir(path.dirname(info), { recursive: true });
      await writeFile(info, 'stale');
      const source = input.fixture.path('d.ts');
      const before = await stat(source);
      const requests: string[] = [];
      registerRemoteCompletenessVerifier(input.graph, {
        desiredRevision: input.graph.artifactPlan.desiredRevision,
        async verifyExecution() {
          // The stale build info disappears only after mutation authorization.
          const stage = existsSync(info) ? 'mutation' : 'launch';
          requests.push(stage);
          if (change === stage) {
            await writeFile(source, 'export const d = 2;');
            await utimes(source, before.atime, before.mtime);
          }
          if (stage === 'launch') {
            // Input drift takes priority over a simultaneous conflict.
            if (change === 'stale') return { verified: false as const };
            if (change === 'missing')
              return {
                verified: true,
                observations: { conflicts: [], missing: ['Missing receipt.'] },
              };
            if (change === 'conflict' || change === 'launch')
              return {
                verified: true,
                observations: {
                  conflicts: ['Missing declaration provider.'],
                  missing: ['Missing receipt.'],
                },
              };
          }
          const response = {
            verified: stage !== 'launch' || change !== 'incomplete',
            observations: { conflicts: [], missing: [] },
          };
          if (stage === 'launch' && change === 'truncated')
            Reflect.deleteProperty(response, 'observations');
          return response;
        },
      });
      const selected = { ...input, targets: [target] };
      const result = await executeAdmissionScope(selected);
      expect(requests).toEqual(
        change === 'mutation' ? ['mutation'] : ['mutation', 'launch'],
      );
      expect(existsSync(info)).toBe(change === 'mutation');
      expect(input.started).toEqual(
        change === 'stable' ? [target.sourceConfigPath] : [],
      );
      if (change === 'stable') expect(result.passed).toBe(true);
      else {
        expectRejectedTarget(
          selected,
          result,
          change === 'conflict' ? 'denied' : 'unavailable',
          change === 'mutation' ? 'mutation' : 'launch',
        );
        if (change === 'conflict' || change === 'missing')
          expect(result.failedTargets[0]?.admission?.diagnostics).toEqual(
            (change === 'conflict'
              ? ['Missing declaration provider.', 'Missing receipt.']
              : ['Missing receipt.']
            ).map((message) => ({
              code: 'LIMINA_EXECUTION_COMPILATION_UNAVAILABLE',
              message,
            })),
          );
      }
    },
  );

  it.runIf(workflowMode() === 'active')(
    'stops only the target whose evidence request is cancelled',
    async () => {
      const input = await createAdmissionScopeFixture(false, false);
      registerRemoteCompletenessVerifier(input.graph, {
        desiredRevision: input.graph.artifactPlan.desiredRevision,
        async verifyExecution(_closure, invocation) {
          if (invocation.configPath === input.targets[0]!.configPath)
            throw new DOMException('Evidence request cancelled.', 'AbortError');
          return {
            verified: true,
            observations: { conflicts: [], missing: [] },
          };
        },
      });
      const result = await executeAdmissionScope(input);
      expect(input.started).toEqual([input.fixture.path('tsconfig.d.json')]);
      expectRejectedTarget(input, result, 'unavailable', 'mutation');
      expect(result.failedTargets[0]?.message).toContain(
        'Evidence request cancelled.',
      );
    },
  );

  it('governs transitive implicit references absent from dependency edges', async () => {
    const input = await createAdmissionScopeFixture(true, false, true);
    expect(input.graph.dependencyEdges).toEqual([]);
    const result = await executeAdmissionScope(input);
    expect(input.started).toEqual([input.fixture.path('tsconfig.d.json')]);
    expect(result.failedTargets[0]?.message).toContain('transitive denial');
    expect(result.failedTargets[0]?.admission?.decision).toBe('denied');
  });

  it.each([
    ['b', 'private provider'],
    ['c', 'transitive denial'],
  ])(
    'reports all reasons for the first denied reference to %s',
    async (target, reason) => {
      const input = await createAdmissionScopeFixture(
        true,
        target === 'b',
        true,
        [
          {
            from: 'tsconfig.*.json',
            deny: {
              refs: [
                { path: `tsconfig.${target}*.json`, reason: 'shared boundary' },
              ],
            },
          },
        ],
      );
      const result = await executeAdmissionScope(input);
      expect(input.started).toEqual([input.fixture.path('tsconfig.d.json')]);
      expect(result.failedTargets[0]?.admission).toMatchObject({
        decision: 'denied',
        diagnostics: [
          { finding: { presentation: { reason } } },
          { finding: { presentation: { reason: 'shared boundary' } } },
        ],
      });
    },
  );

  it.each([false, true])(
    'rejects the applicable reference and continues an independent target (isImplicit=%s)',
    async (isImplicit) => {
      const input = await createAdmissionScopeFixture(isImplicit);
      const original = JSON.stringify(input.graph.dependencyAnalysis);
      const result = await executeAdmissionScope(input);
      expect(result.passed).toBe(false);
      expect(result.failureKind).toBe('execution-admission');
      expect(input.started).toEqual([input.fixture.path('tsconfig.d.json')]);
      expect(result.results).toHaveLength(1);
      expectRejectedTarget(input, result, 'denied', 'mutation');
      expect(result.failedTargets[0]).not.toHaveProperty('exitCode');
      const issues = buildAdmissionFailureIssues(
        input,
        result,
        'Review the applicable reference rule.',
      );
      expect(issues[0]).toMatchObject({
        code: 'LIMINA_CHECKER_BUILD_ADMISSION_REJECTED',
        task: 'checker:build',
      });
      expect(JSON.stringify(input.graph.dependencyAnalysis)).toBe(original);
    },
  );

  it.each(['implicitRefs', 'extends'])(
    'invalidates changed %s without rejecting an independent target',
    async (field) => {
      const input = await createAdmissionScopeFixture(false, false);
      const file = input.fixture.path('tsconfig.a.json');
      const config = JSON.parse(await readFile(file, 'utf8'));
      if (field === 'implicitRefs')
        config.liminaOptions = {
          implicitRefs: [{ path: './tsconfig.c.json', reason: 'new relation' }],
        };
      else config.extends = './tsconfig.c.json';
      await writeFile(file, JSON.stringify(config));
      const result = await executeAdmissionScope(input);
      expect(input.started).toEqual([input.fixture.path('tsconfig.d.json')]);
      expectRejectedTarget(input, result, 'unavailable');
      const issues = buildAdmissionFailureIssues(
        input,
        result,
        'Reanalyze the changed inputs.',
        true,
      );
      const inputDiagnostic = expect.stringContaining(
        'LIMINA_EXECUTION_INPUT_UNAVAILABLE',
      );
      expect(issues[0]!.evidence).toEqual(
        expect.arrayContaining([
          { label: 'execution decision', value: 'unavailable' },
          { label: 'execution stage', value: 'mutation' },
          { label: 'execution target', value: input.targets[0]!.id },
          {
            label: 'execution diagnostics',
            lines: expect.arrayContaining([inputDiagnostic]),
          },
        ]),
      );
    },
  );

  it('rejects changed invocation rules instead of rebasing the configuration', async () => {
    const input = await createAdmissionScopeFixture(false, false);
    input.config.graph!.rules.push({
      from: 'tsconfig.a.json',
      deny: { refs: [] },
    });
    const result = await executeAdmissionScope(input);
    expect(input.started).toEqual([]);
    expect(result.failureKind).toBe('execution-admission');
    expect(result.failedTargets).toHaveLength(2);
  });

  it('does not apply an unselected label and invalidates only necessary source evidence', async () => {
    const input = await createAdmissionScopeFixture(false, false);
    await writeFile(input.fixture.path('a.ts'), 'export const a = "changed";');
    const result = await executeAdmissionScope(input);
    expectRejectedTarget(input, result, 'unavailable');
    expect(input.started).toEqual([input.fixture.path('tsconfig.d.json')]);
  });
});

it('authenticates permit identity, scope and callback lifetime before consumption', async () => {
  const input = await createAdmissionScopeFixture(true, false);
  const admission = new ExecutionAdmission(
    input.preflight,
    input.graph,
    input.targets,
  );
  const [target, other] = input.targets;
  const effects: string[] = [];
  let escaped: ExecutionPermit;
  const expectPermitRejected = (
    permit: ExecutionPermit,
    candidateTarget = target!,
    stage: 'launch' | 'mutation' = 'launch',
    message = 'invalid or expired',
  ) =>
    expect(
      admission.assertPermit(permit, candidateTarget, stage),
    ).rejects.toThrow(message);
  const result = await admission.withAuthorizedTarget(
    target!,
    'launch',
    async (permit) => {
      escaped = permit;
      const serialized = JSON.stringify(permit);
      for (const forged of [{ ...permit }, JSON.parse(serialized)])
        await expectPermitRejected(forged);
      await expectPermitRejected(permit, other!, 'launch');
      await expectPermitRejected(permit, target!, 'mutation');

      const providers = input.preflight.providers;
      input.preflight.providers = {
        ...providers,
        releaseDependencyMemos: () => {},
        dispose: () => {},
      };
      await expectPermitRejected(permit);
      input.preflight.providers = providers;

      target!.args.push('--verbose');
      await expectPermitRejected(permit);
      target!.args.pop();

      const artifactPlan = input.graph.artifactPlan;
      input.graph.artifactPlan = {
        ...artifactPlan,
        desiredRevision: identifier<'MaterializationRevision'>(
          `${artifactPlan.desiredRevision}-changed`,
        ),
      };
      await expectPermitRejected(permit);
      input.graph.artifactPlan = artifactPlan;

      const namespace = input.preflight.artifactNamespace;
      input.preflight.artifactNamespace = { ...namespace };
      await expectPermitRejected(permit);
      input.preflight.artifactNamespace = namespace;

      input.targets.push({ ...other!, args: ['--changed-selection'] });
      await expectPermitRejected(
        permit,
        target!,
        'launch',
        'selection changed',
      );
      input.targets.pop();

      const declaration = input.graph.sourceToDts
        .get('tsc')!
        .get(input.fixture.path('tsconfig.a.json'))!;
      const generated = input.graph.generatedFiles.get(declaration)!;
      const changed = JSON.parse(generated);
      changed.references = [];
      await writeFile(declaration, JSON.stringify(changed));
      await expectPermitRejected(permit);
      await writeFile(declaration, generated);

      await admission.assertPermit(permit, target!, 'launch');
      effects.push('authorized launch');
    },
  );
  expect(result.state).toBe('executed');
  await expectPermitRejected(escaped!);
  expect(effects).toEqual(['authorized launch']);
});

it.each(['mutation', 'launch'] as const)(
  'rejects same-mtime source drift at %s after shared read-only evidence',
  async (stage) => {
    const input = await createAdmissionScopeFixture(true, false);
    const admission = new ExecutionAdmission(
      input.preflight,
      input.graph,
      input.targets,
    );
    const target = input.targets[0]!;
    const file = input.fixture.path('a.ts');
    const contents = await readFile(file, 'utf8');
    const before = await stat(file);
    let effects = 0;
    const allowed = await admission.withAuthorizedTarget(
      target,
      stage,
      async (permit) => {
        await admission.assertPermit(permit, target, stage);
        effects += 1;
      },
    );
    expect(allowed.state).toBe('executed');
    await admission.withReadOnlyValidation(async () => {
      await admission.withTargetEvidence(target, async () => {});
      await admission.withTargetEvidence(target, async () => {});
      const result = await admission.withAuthorizedTarget(
        target,
        stage,
        async (permit) => {
          await writeFile(file, `${contents}\n// changed`);
          await utimes(file, before.atime, before.mtime);
          await admission.assertPermit(permit, target, stage);
          effects += 1;
        },
      );
      expect(result.state).toBe('refused');
    });
    expect(effects).toBe(1);
  },
);

it.each(['tsc', 'vue-tsc'])(
  'revokes %s declaration owner checking before launching a previously admitted target',
  async (checker) => {
    const fixture = await createManagedFixture(
      declarationAdmissionFiles('declaration-admission'),
    );
    if (checker === 'vue-tsc')
      await linkInstalledPackages(fixture, ['vue-tsc', 'typescript']);
    const preflight = createGovernancePreflight(fixture, {
      cache: false,
      regions: { checkers: { [checker]: { include: ['tsconfig.json'] } } },
    });
    const { graph, target, admission } = await prepareBuildTarget(
      fixture,
      preflight,
      { checkerName: checker, mode: 'source', sourceConfig: 'tsconfig.a.json' },
    );
    let launches = 0;
    const run = () =>
      admission.withAuthorizedTarget(target, 'launch', async (permit) => {
        await admission.assertPermit(permit, target, 'launch');
        launches++;
      });
    expect((await run()).state).toBe('executed');
    const recordUnexpectedLaunch = async () => {
      launches++;
    };
    for (const buildArguments of [
      [...target.args, '--noCheck'],
      target.args.map((argument, index) =>
        index === 2 ? 'tsconfig.b.json' : argument,
      ),
    ]) {
      const changed = { ...target, args: buildArguments };
      const fresh = new ExecutionAdmission(preflight, graph, [changed]);
      const result = await fresh.withAuthorizedTarget(
        changed,
        'launch',
        recordUnexpectedLaunch,
      );
      expect(result.state).toBe('refused');
      if (result.state === 'refused')
        expect(
          result.rejection.diagnostics.map((item) => item.message).join('\n'),
        ).toContain('qualified checker build target');
    }
    await writeFile(
      fixture.path('tsconfig.b.json'),
      '{"compilerOptions":{"types":[],"skipLibCheck":true},"files":["b.d.ts"]}',
    );
    await expect(run()).rejects.toBeInstanceOf(AnalysisInputDriftError);
    expect(launches).toBe(1);
  },
);

it('rechecks Vue inputs added after a daemon selection was registered', async () => {
  const fixture = await createManagedFixture({
    ...declarationAdmissionFiles('vue-late-input'),
    'options.cjs': 'module.exports = 1;',
  });
  await linkInstalledPackages(fixture, ['vue-tsc', 'typescript']);
  const preflight = createGovernancePreflight(fixture, {
    cache: false,
    regions: { checkers: { 'vue-tsc': { include: ['tsconfig.json'] } } },
  });
  const { graph } = await preflight.ensureGeneratedArtifactsMaterialized();
  const config = fixture.path('tsconfig.a.json');
  const leaf = graph.sourceToDts.get('vue-tsc')!.get(config)!;
  const selection = new SelectedExecutionInputs(graph, {
    mode: 'scope',
    snapshotId: 'active',
    configs: [config],
    executedConfigs: [leaf],
    paths: [config],
  });
  const validate = () => selection.validate(undefined, new EpochInputReplay());
  const file = fixture.path('options.cjs');
  expect(await validate()).not.toContain(file);
  generatedVueExecutionInputs(graph, leaf).run(() =>
    readAnalysisFileDigest(file),
  );
  expect(await validate()).toContain(file);
  expect(await validate()).not.toContain(file);
  const before = await stat(file);
  await writeFile(file, 'module.exports = 2;');
  await utimes(file, before.atime, before.mtime);
  await expect(validate()).rejects.toThrow(AnalysisInputDriftError);
});

it('revokes Vue declaration receipts when the actual CLI entry changes', async () => {
  const fixture = await createManagedFixture(
    declarationAdmissionFiles('vue-entry-admission'),
  );
  const vuePackageJson = moduleRequire.resolve('vue-tsc/package.json');
  const fromVue = createRequire(vuePackageJson);
  await cp(path.dirname(vuePackageJson), fixture.path('node_modules/vue-tsc'), {
    recursive: true,
  });
  await linkInstalledPackages(
    fixture,
    ['typescript', '@vue/language-core', '@volar/typescript'],
    { resolveFrom: fromVue },
  );
  const preflight = createGovernancePreflight(fixture, {
    cache: false,
    regions: { checkers: { 'vue-tsc': { include: ['tsconfig.json'] } } },
  });
  const { graph, target, counter } = await prepareBuildTarget(
    fixture,
    preflight,
    { checkerName: 'vue-tsc', mode: 'entry' },
  );
  expect((await counter.run()).status).toBe(0);
  const entry = fixture.path('node_modules/vue-tsc/bin/vue-tsc.js');
  await writeFile(
    entry,
    `${await readFile(entry, 'utf8')}\n// Changed execution entry.\n`,
  );
  expect((await counter.run()).status).toBe('admission-rejected');
  // Creating a new admission object cannot adopt a changed entry using the
  // earlier candidate receipt: its original compiler-read fence still binds.
  const renewed = new ExecutionAdmission(preflight, graph, [target]);
  expect((await counter.run(renewed)).status).toBe('admission-rejected');
  expect(counter.starts()).toBe(1);
});

it('promotes a successful fresh validation replay to the active read-only phase and leaves it invalidated on failure', async () => {
  const validation = new ExecutionInputValidation();
  await validation.run(async () => {
    const initial = validation.read();
    expect(validation.read()).toBe(initial);

    let promoted: ReturnType<ExecutionInputValidation['read']> | undefined;
    await validation.withFresh(async (replay) => {
      expect(replay).not.toBe(initial);
      // Concurrent read-only checks keep their active baseline while fresh
      // validation is in flight; only drift or explicit writes invalidate it.
      expect(validation.read()).toBe(initial);
      promoted = replay;
    });
    expect(validation.read()).toBe(promoted);

    await expect(
      validation.withFresh(async (replay) => {
        expect(replay).not.toBe(promoted);
        throw new Error('drift');
      }),
    ).rejects.toThrow('drift');

    const afterFailure = validation.read();
    expect(afterFailure).not.toBe(promoted);
    expect(afterFailure).not.toBe(initial);
  });
});
