import { compareCodeUnits } from '#utils/collections';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import type {
  AnalysisSnapshot,
  InputDependency,
} from '../../core/analysis-cache/contracts';
import { decodeData } from '../../core/analysis-cache/data-codec';
import type { GeneratedTsconfigGraphManifest } from '../../core/build-graph/manifest-types';
import {
  readStoredAnalysisSnapshot,
  writeStoredAnalysisSnapshot,
} from './analysis-snapshot';
import {
  type BundledTestRunner,
  bundleLiminaTestEntries,
} from './bundled-runner';
import { graphMeaning } from './native-meaning';
import { createFixturePathResolver, toPortablePath } from './path';
import type { VueRunnerOptions } from './vue-cache-runner';

const runnerState: { current?: BundledTestRunner } = {};

export async function prepareVueCacheRunner(): Promise<BundledTestRunner> {
  if (runnerState.current === undefined) {
    runnerState.current = await bundleLiminaTestEntries({
      entries: {
        runner: fileURLToPath(new URL('vue-cache-runner.ts', import.meta.url)),
      },
      name: 'vue-cache',
      primaryEntry: 'runner',
    });
  }
  return runnerState.current;
}

export function cleanupVueCacheRunner(): void {
  runnerState.current?.cleanup();
  runnerState.current = undefined;
}

export interface VueCacheRun {
  events: { name: string; kind: string; count: number }[];
  restored: { configPath: string; contextId: string; frozen: boolean }[];
  graph: { manifest: GeneratedTsconfigGraphManifest; ownershipPlan: unknown };
  passed: boolean;
  vuePrograms: number;
  diagnostics: string[];
  declarationAdapters: string[];
  outputConfigs: string[];
  generation: number;
  identities: { generation: number; hasRuntime: boolean }[];
  execution?: {
    before: number | string;
    after: number | string;
    starts: number;
  };
}

export function createVueCacheFixture(options: { noLib?: boolean } = {}) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-vue-cache-'));
  const rootDirectory = realpathSync.native(temporary);
  const file = createFixturePathResolver(rootDirectory);
  const write = (name: string, content: string) => {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), content);
  };
  write(
    'package.json',
    JSON.stringify({
      name: 'fixture',
      private: true,
      type: 'module',
      packageManager: 'npm@11.6.1',
    }),
  );
  write(
    'package-lock.json',
    JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }),
  );
  for (const name of ['typescript', 'vue-tsc', 'vue']) {
    const target = path.dirname(
      createRequire(import.meta.url).resolve(`${name}/package.json`),
    );
    mkdirSync(file('node_modules'), { recursive: true });
    symlinkSync(target, file('node_modules', name), 'junction');
  }
  write(
    'limina.config.mjs',
    `export default {regions:{source:{include:['vue/src/**/*.{ts,vue}','native/src/**/*.ts']},checkers:{'vue-tsc':{include:['vue/tsconfig.json']},tsc:{include:['native/tsconfig.json']}}}};`,
  );
  const compilerOptions = {
    composite: true,
    declaration: true,
    noLib: options.noLib,
    types: [],
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    allowArbitraryExtensions: true,
    outDir: 'dist',
  };
  write(
    'vue/tsconfig.json',
    JSON.stringify({ compilerOptions, include: ['src/**/*'] }),
  );
  write(
    'native/tsconfig.json',
    JSON.stringify({ compilerOptions, include: ['src/**/*'] }),
  );
  write('native/src/index.ts', 'export const native = 1;');
  write(
    'vue/src/Widget.vue',
    `<script setup lang="ts">import theme from './theme.css'; import { value } from './value.js'; const result = value + theme;</script><template>{{result}}</template>`,
  );
  write('vue/src/value.ts', 'export const value = 1;');
  write(
    'vue/src/index.ts',
    "import { value } from './value.js'; export { value };",
  );
  write('vue/src/theme.css', '.theme { color: red; }');
  write(
    'vue/src/ambient.d.ts',
    'declare module "*.css" { const value: string; export default value; }',
  );
  const run = (
    options: Omit<VueRunnerOptions, 'handoff'> = {},
  ): VueCacheRun => {
    if (runnerState.current === undefined) {
      throw new Error(
        'Call prepareVueCacheRunner() in beforeAll before running Vue cache fixtures.',
      );
    }
    const output = execFileSync(
      process.execPath,
      [
        runnerState.current.entryPath,
        file('limina.config.mjs'),
        JSON.stringify(options),
      ],
      { encoding: 'utf8' },
    );
    return JSON.parse(output.trim().split('\n').at(-1)!);
  };
  const runHandoff = (options: {
    dependency: InputDependency;
    oldTime: number;
    tool: string;
  }): {
    before: boolean;
    wasDependency: boolean;
    same: boolean;
    changed: boolean;
    newVersion: boolean;
  } => {
    if (runnerState.current === undefined) {
      throw new Error(
        'Call prepareVueCacheRunner() in beforeAll before running Vue cache fixtures.',
      );
    }
    const output = execFileSync(
      process.execPath,
      [
        runnerState.current.entryPath,
        file('limina.config.mjs'),
        JSON.stringify({ handoff: options }),
      ],
      { encoding: 'utf8' },
    );
    return JSON.parse(output.trim().split('\n').at(-1)!);
  };
  const snapshotFile = () => {
    const base = file('.limina/cache/analysis-v2');
    const entry = readdirSync(base, { recursive: true }).find(
      (name) => typeof name === 'string' && name.endsWith('index.liminainfo'),
    );
    if (typeof entry !== 'string')
      throw new Error('Expected published analysis snapshot.');
    return file('.limina/cache/analysis-v2', entry);
  };
  const snapshot = (): AnalysisSnapshot => {
    return readStoredAnalysisSnapshot(snapshotFile());
  };
  return {
    rootDir: rootDirectory,
    path: file,
    write,
    run,
    runHandoff,
    snapshot,
    writeSnapshot: (value: AnalysisSnapshot) =>
      writeStoredAnalysisSnapshot(snapshotFile(), value),
    snapshotFile,
    cleanup: () => rmSync(rootDirectory, { recursive: true, force: true }),
  };
}

export function cacheMetric(run: VueCacheRun, kind: string): number {
  return run.events
    .filter((event) => event.kind === kind)
    .reduce((sum, event) => sum + event.count, 0);
}

const fixtures: ReturnType<typeof createVueCacheFixture>[] = [];

export function cleanupVueCacheFixtures(): void {
  for (const current of fixtures.splice(0)) current.cleanup();
}

export const bundlerOptions = {
  composite: true,
  types: [],
  module: 'ESNext',
  moduleResolution: 'Bundler',
};

export const es2022BundlerOptions = { ...bundlerOptions, target: 'ES2022' };

export const compositeDistributionOptions = {
  ...es2022BundlerOptions,
  declaration: true,
  outDir: 'dist',
};

export function tsconfigJson(
  compilerOptions: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({ compilerOptions, ...extra });
}

export function readJsonFile<T = Record<string, unknown>>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

export function expectRestored(run: VueCacheRun): void {
  expect(run.passed).toBe(true);
  expect({
    vuePrograms: run.vuePrograms,
    semanticPrograms: cacheMetric(run, 'semanticPrograms'),
  }).toEqual({ vuePrograms: 0, semanticPrograms: 0 });
  expect(cacheMetric(run, 'restoredVueContexts')).toBeGreaterThan(0);
  expect(cacheMetric(run, 'graphBuilds')).toBeGreaterThan(0);
}

export function expectCold(run: VueCacheRun): void {
  expect(run.vuePrograms).toBeGreaterThan(0);
  expect(cacheMetric(run, 'graphBuilds')).toBeGreaterThan(0);
}

export function expectExecutionDriftRejected(run: VueCacheRun): void {
  expectRestored(run);
  expect(run.execution).toEqual({
    before: 0,
    after: 'admission-rejected',
    starts: 1,
  });
}

export function expectUnaffectedVueRestored(run: VueCacheRun): void {
  expect(run.passed).toBe(true);
  expect(run.vuePrograms).toBe(0);
  expect(cacheMetric(run, 'restoredVueContexts')).toBeGreaterThan(0);
}

export function createFixture(
  options?: Parameters<typeof createVueCacheFixture>[0],
) {
  const base = createVueCacheFixture(options);
  fixtures.push(base);
  const writeFiles = (files: Record<string, string>) => {
    for (const [relativePath, content] of Object.entries(files))
      base.write(relativePath, content);
  };
  const updateJson = <T = Record<string, unknown>>(
    relativePath: string,
    mutate: (value: T) => T | void,
  ): T => {
    const current = readJsonFile<T>(base.path(relativePath));
    const updated = mutate(current) ?? current;
    base.write(relativePath, JSON.stringify(updated));
    return updated;
  };
  const references = (run: VueCacheRun, source = 'vue/tsconfig.json') => {
    const checker = run.graph.manifest.checkers['vue-tsc']!;
    const output = base.path(checker.sourceToDts[source]!);
    const config = readJsonFile<{ references?: { path: string }[] }>(output);
    return (config.references ?? [])
      .map((reference) =>
        toPortablePath(path.resolve(path.dirname(output), reference.path)),
      )
      .sort(compareCodeUnits);
  };
  const provider = (run: VueCacheRun, name = 'vue/provider/tsconfig.json') =>
    base.path(run.graph.manifest.checkers['vue-tsc']!.sourceToDts[name]!);
  const contexts = (snapshot: AnalysisSnapshot = base.snapshot()) => {
    const rows = Object.values(snapshot.vueContexts);
    return {
      source: rows.find(
        (context) =>
          context.project.configPath === base.path('vue/tsconfig.json'),
      ),
      projected: rows.filter(
        (context) => context.project.sourceConfigPath !== undefined,
      ),
    };
  };
  const modules = () => {
    const snapshot = base.snapshot();
    return Object.values(snapshot.vueContexts).flatMap((context) =>
      Object.values(context.moduleResolutions).map(
        ({ result, dependencies }) => ({
          ...(decodeData(result) as {
            resolvedModule?: { resolvedFileName: string };
            failedLookupLocations?: string[];
          }),
          inputs: dependencies.map(({ inputId }) => snapshot.inputs[inputId]),
        }),
      ),
    );
  };
  const expectRestoredReferences = (expected: string[]): VueCacheRun => {
    const warm = base.run();
    expectRestored(warm);
    expect(references(warm)).toEqual(expected);
    return warm;
  };
  const expectWarmAndForced = (
    baseline: VueCacheRun,
    shouldCompareMeaning = false,
  ): [VueCacheRun, VueCacheRun] => {
    const project = shouldCompareMeaning
      ? graphMeaning
      : (graph: VueCacheRun['graph']) => graph;
    const warm = base.run();
    expectRestored(warm);
    expect(project(warm.graph)).toEqual(project(baseline.graph));
    const forced = base.run({ force: true });
    expectCold(forced);
    expect(project(forced.graph)).toEqual(project(baseline.graph));
    return [warm, forced];
  };
  return {
    ...base,
    writeFiles,
    updateJson,
    references,
    provider,
    contexts,
    modules,
    expectRestoredReferences,
    expectWarmAndForced,
  };
}

export function crossProjectFixture(options: { noLib?: boolean } = {}) {
  const fixture = createFixture(options);
  fixture.writeFiles({
    'limina.config.mjs':
      "export default {regions:{source:{include:['vue/src/**/*.{ts,vue}','vue/provider/*.ts','native/src/**/*.ts']},checkers:{'vue-tsc':{include:['vue/tsconfig.json','vue/provider/tsconfig.json']},tsc:{include:['native/tsconfig.json']}}}};",
    'vue/provider/index.ts': 'export const shared = 1;',
    'vue/provider/tsconfig.json': tsconfigJson(
      { ...compositeDistributionOptions, noLib: options.noLib },
      { include: ['index.ts'] },
    ),
    'vue/src/Widget.vue':
      '<script setup lang="ts">import { shared } from \'../provider/index.js\';</script><template>{{shared}}</template>',
  });
  return fixture;
}
