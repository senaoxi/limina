import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import type { AnalysisMetricMeasurement } from '../../application/analysis/analysis-run';
import type { AnalysisProfile } from '../../application/analysis/observability';
import { parseTypeScriptCommandLine } from '../../checker/project-base';
import { NativeAnalysisCache } from '../../core/analysis-cache/native-cache';
import { parseAnalysisSnapshot } from '../../core/analysis-cache/snapshot-schema';
import type { CheckerOwnershipPlan } from '../../core/build-graph/checker-ownership-types';
import type { GeneratedTsconfigGraphManifest } from '../../core/build-graph/manifest-types';
import type { GeneratedDependencyEdge } from '../../core/build-graph/types';
import { createBoundedTypeScriptSemanticContext } from '../../core/typescript-semantic';
import type { TypeScriptSemanticProject } from '../../core/typescript-semantic/contracts';
import { createWorkspaceSourceBoundary } from '../../core/typescript-semantic/workspace-source-boundary';
import { createLiminaArtifactNamespace } from '../../domain/artifacts/namespace';
import { AnalysisCacheStore } from '../../preflight/analysis-cache-store';
import { readStoredAnalysisSnapshot } from './analysis-snapshot';
import {
  type BundledTestRunner,
  bundleLiminaTestEntries,
} from './bundled-runner';
import type { FullCacheRunOptions } from './full-cache-runner';
import { withFixtureGovernanceRoot } from './governance-root';
import { readFixtureSourceCoverage } from './native-coverage';
import { createFixturePathResolver } from './path';

export type RunCacheOptions = FullCacheRunOptions;

export interface GraphRunResult {
  ambiguities: { sourceConfigPath: string; checkers: string[] }[];
  graph: {
    manifest: GeneratedTsconfigGraphManifest;
    ownershipPlan: CheckerOwnershipPlan;
    edges: GeneratedDependencyEdge[];
  };
  events: AnalysisMetricMeasurement[];
  isPassed: boolean;
}

export interface ProfiledGraphRunResult extends GraphRunResult {
  profile: AnalysisProfile;
}

const runnerState: { current?: BundledTestRunner } = {};

export async function prepareFullCacheRunner(
  name = 'full-cache',
): Promise<BundledTestRunner> {
  if (runnerState.current === undefined) {
    runnerState.current = await bundleLiminaTestEntries({
      entries: {
        'checker-host-process': fileURLToPath(
          new URL('../../typecheck/host-process.ts', import.meta.url),
        ),
        cli: fileURLToPath(new URL('../../cli.ts', import.meta.url)),
        'flow-renderer-process': fileURLToPath(
          new URL('../../flow/renderer-process.ts', import.meta.url),
        ),
        runner: fileURLToPath(new URL('full-cache-runner.ts', import.meta.url)),
      },
      name,
      primaryEntry: 'runner',
      useTypeScriptPeerPlugin: true,
    });
  }
  return runnerState.current;
}

export function cleanupFullCacheRunner(): void {
  runnerState.current?.cleanup();
  runnerState.current = undefined;
}

export function getFullCacheRunnerEntryPath(): string {
  if (runnerState.current === undefined) {
    throw new Error(
      'Call prepareFullCacheRunner() in beforeAll before running full-cache fixtures.',
    );
  }
  return runnerState.current.entryPath;
}

function getFullCacheCliEntryPath(): string {
  if (runnerState.current === undefined) {
    throw new Error(
      'Call prepareFullCacheRunner() in beforeAll before running full-cache fixtures.',
    );
  }
  return runnerState.current.entryPaths.cli!;
}

const roots: string[] = [];

export function cleanupFullCacheRoots(): void {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
}

export const defaultFixtureFiles = {
  'package.json': JSON.stringify({
    name: 'fixture',
    private: true,
    type: 'commonjs',
    packageManager: 'npm@11.6.1',
  }),
  'package-lock.json': JSON.stringify({
    name: 'fixture',
    lockfileVersion: 3,
    packages: { '': {} },
  }),
  'limina.config.mjs':
    'export default {regions: {checkers:{tsc:{include:["tsconfig.json"]}}}};',
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      composite: true,
      declaration: true,
      noLib: true,
      types: [],
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      outDir: 'dist',
    },
    include: ['src/**/*.ts'],
  }),
  'src/a.ts': "import type { V } from './value.js'; export type T = V;",
  'src/value.d.ts': 'export interface V { value: string }',
};

export const declarationGovernanceCompilerOptions = {
  // These cases govern fixture declarations, independently of default libs.
  noLib: true,
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  types: [],
};

export const declarationCandidateGenerationEvent = expect.objectContaining({
  name: 'declaration-candidate',
  kind: 'generation',
  count: 1,
});

export function fixture(
  initialFiles: Record<string, string> = defaultFixtureFiles,
) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-full-cache-'));
  const root = realpathSync.native(temporary);
  roots.push(root);
  const file = createFixturePathResolver(root);
  const write = (name: string, content: string) => {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), content);
  };
  const writeFiles = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) write(name, content);
  };
  const writeJson = (name: string, value: unknown) =>
    write(name, JSON.stringify(value));
  const readJson = <T = Record<string, unknown>>(name: string): T =>
    JSON.parse(readFileSync(file(name), 'utf8')) as T;
  const updateJson = <T = Record<string, unknown>>(
    name: string,
    mutate: (value: T) => T | void,
  ): T => {
    const current = readJson<T>(name);
    const updated = mutate(current) ?? current;
    writeJson(name, updated);
    return updated;
  };
  const writeSolution = (referencePaths: readonly string[]) =>
    writeJson('tsconfig.json', {
      files: [],
      references: referencePaths.map((referencePath) => ({
        path: referencePath,
      })),
    });

  writeFiles(initialFiles);

  const config = withFixtureGovernanceRoot({
    rootDir: root,
    configPath: file('limina.config.mjs'),
    regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
  });
  const store = (options?: {
    configPath?: string;
    identity?: string;
    configVersion?: string;
  }) =>
    new AnalysisCacheStore({
      namespace: createLiminaArtifactNamespace({
        rootDir: root,
        generation: 0,
      }),
      configPath: options?.configPath ?? config.configPath,
      identity: options?.identity ?? 'unused',
      ...(options?.configVersion !== undefined && {
        configVersion: options.configVersion,
      }),
    });
  const readSnapshot = () => readStoredAnalysisSnapshot(store().path);
  const captureStore = () => {
    const storePath = store().path;
    const before = {
      bytes: readFileSync(storePath),
      mtime: statSync(storePath).mtimeMs,
    };
    return () => {
      expect(readFileSync(storePath)).toEqual(before.bytes);
      expect(statSync(storePath).mtimeMs).toBe(before.mtime);
    };
  };
  const project = (name = 'tsconfig.json'): TypeScriptSemanticProject => {
    const { parsed } = parseTypeScriptCommandLine({
      parseOptions: {
        configPath: file(name),
        projectRootDir: path.dirname(file(name)),
      },
    });
    return {
      analysisBinding: { phase: 'locked', checker: 'tsc' },
      admissionMode: 'coverage-bounded',
      configPath: file(name),
      fileNames: parsed.fileNames,
      options: parsed.options,
      projectReferences: parsed.projectReferences,
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        parsed.fileNames,
        undefined,
        readFixtureSourceCoverage([file(name)]),
      ),
    };
  };
  const execute = <T>(script: string): T => {
    const runnerURL = pathToFileURL(getFullCacheRunnerEntryPath()).href;
    const cliURL = pathToFileURL(getFullCacheCliEntryPath()).href;
    write(
      'cache-runner.mjs',
      `
import { executeCli } from ${JSON.stringify(cliURL)};
import {
  AnalysisObserver,
  createDefaultRunner,
  createPreflightGenerationController,
  createRunHelpers,
  ensureBuilt,
  isRunGraphCheckImpl,
  LiminaPreflightManager,
  loadConfig,
  runGraphExportImpl,
  runWithProfile,
} from ${JSON.stringify(runnerURL)};
const { runCache, profileGraph } = createRunHelpers(${JSON.stringify(file('limina.config.mjs'))}, ${JSON.stringify(root)});
${script}`,
    );
    const output = execFileSync(process.execPath, [file('cache-runner.mjs')], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const lastLine = output.trim().split('\n').at(-1)!;
    return JSON.parse(lastLine);
  };
  const runCache = (options: RunCacheOptions = {}): GraphRunResult => {
    const output = execFileSync(
      process.execPath,
      [
        getFullCacheRunnerEntryPath(),
        'runCache',
        file('limina.config.mjs'),
        root,
        JSON.stringify(options),
      ],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    return JSON.parse(output.trim().split('\n').at(-1)!);
  };
  const profileGraph = (
    options: RunCacheOptions = {},
  ): ProfiledGraphRunResult => {
    const output = execFileSync(
      process.execPath,
      [
        getFullCacheRunnerEntryPath(),
        'profileGraph',
        file('limina.config.mjs'),
        root,
        JSON.stringify(options),
      ],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    return JSON.parse(output.trim().split('\n').at(-1)!);
  };
  const runCli = (arguments_: readonly string[]) =>
    execFileSync(
      process.execPath,
      [getFullCacheCliEntryPath(), ...arguments_],
      { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
  return {
    root,
    file,
    write,
    writeFiles,
    writeJson,
    readJson,
    updateJson,
    writeSolution,
    config,
    store,
    readSnapshot,
    captureStore,
    project,
    execute,
    runCache,
    profileGraph,
    runCli,
  };
}

export type FullCacheFixture = ReturnType<typeof fixture>;

export function fixtureCache(
  previous?: ConstructorParameters<typeof NativeAnalysisCache>[1],
): NativeAnalysisCache {
  return new NativeAnalysisCache('fixture', previous, 'fixture-config');
}

export function readFixtureSnapshot(storePath: string) {
  return parseAnalysisSnapshot(
    readStoredAnalysisSnapshot(storePath),
    'fixture',
  );
}

export function cacheCount(result: GraphRunResult, kind: string): number {
  return result.events.find((event) => event.kind === kind)?.count ?? 0;
}

export function expectRestoredFacts(result: GraphRunResult): void {
  expect(cacheCount(result, 'restoredContexts')).toBeGreaterThan(0);
  expect(cacheCount(result, 'graphBuilds')).toBeGreaterThan(0);
}

export function expectZeroSemanticProgramsEvent(result: GraphRunResult): void {
  expect(result.events).toContainEqual(
    expect.objectContaining({ kind: 'semanticPrograms', count: 0 }),
  );
}

export function expectNoSemanticProgramsBuilt(result: GraphRunResult): void {
  expect(
    result.events.some(
      (event) => event.kind === 'semanticPrograms' && (event.count ?? 0) > 0,
    ),
  ).toBe(false);
}

export function expectWarmRestored(
  workspace: FullCacheFixture,
  referenceGraph: GraphRunResult['graph'],
  options?: RunCacheOptions,
): GraphRunResult {
  const warm = workspace.runCache(options);
  expect(warm.graph).toEqual(referenceGraph);
  expectRestoredFacts(warm);
  return warm;
}

export function analyze(
  project: TypeScriptSemanticProject,
  previous?: NativeAnalysisCache,
) {
  const encoded =
    previous === undefined ? undefined : JSON.stringify(previous.snapshot());
  const snapshot =
    encoded === undefined
      ? undefined
      : parseAnalysisSnapshot(JSON.parse(encoded), 'fixture');
  if (previous !== undefined) expect(snapshot).toBeDefined();
  return analyzeWithCache(project, fixtureCache(snapshot));
}

export function analyzeWithCache(
  project: TypeScriptSemanticProject,
  cache: NativeAnalysisCache,
) {
  const restored = cache.restoreContext(project);
  const context =
    restored ??
    createBoundedTypeScriptSemanticContext(project, { analysisCache: cache });
  const facts = project.fileNames.flatMap((file) =>
    context
      .getImportRecords(file)
      .map((record) => context.getDependencyFact(record)),
  );
  if ('dispose' in context && typeof context.dispose === 'function')
    context.dispose();
  return { cache, facts, restored: restored !== undefined };
}
