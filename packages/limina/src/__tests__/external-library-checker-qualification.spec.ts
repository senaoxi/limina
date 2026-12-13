import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LiminaPreflightManager } from '../preflight/manager';
import { executeCheckerBuildTargets } from '../typecheck/checker/build-execution';
import { createCheckerTarget, createDefaultRunner } from '../typecheck/targets';
import { prepareAndMaterializeGeneratedTsconfigGraph } from './helpers/generated-graph';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const require = createRequire(import.meta.url);
const nativeRoot = path.dirname(
  require.resolve('@typescript/native-preview/package.json'),
);
const options = {
  composite: true,
  module: 'ESNext',
  moduleResolution: 'Bundler',
  target: 'ES2022',
  types: [],
  lib: ['es5'],
};
type Variant =
  | 'path'
  | 'nodenext'
  | 'library'
  | 'source-lib'
  | 'declaration'
  | 'noResolve'
  | 'root'
  | 'ordinary'
  | 'similar';

interface CacheRunnerResult {
  events: { kind: string; count?: number }[];
  launches: number;
  memoryHit: boolean;
  outcome: { status: number | 'admission-rejected' };
}

function privatePackageJson(name: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ name, private: true, ...extra });
}

function tsconfigJson(
  compilerOptionsOverrides: Record<string, unknown> = {},
  files: string[] = ['index.ts'],
  liminaOptions?: Record<string, unknown>,
) {
  return JSON.stringify({
    compilerOptions: { ...options, ...compilerOptionsOverrides },
    files,
    ...(liminaOptions && { liminaOptions }),
  });
}

function implicitReference(targetPath: string, reason = 'Build prerequisite') {
  return { implicitRefs: [{ path: targetPath, reason }] };
}

async function writeFixtureFiles(
  fixture: { path: (...segments: string[]) => string },
  files: Record<string, string>,
) {
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = fixture.path(relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
  }
}

async function writeLibraryReplacement(
  fixture: { path: (...segments: string[]) => string },
  libraryName: string,
  declarationBody: string,
  isInstalled = false,
) {
  const packageDirectory = `a/node_modules/@typescript/lib-${libraryName}`;
  const directory = isInstalled ? packageDirectory : 'a/library';
  const libraryPath = path
    .relative(
      fixture.path(directory),
      require.resolve(`typescript/lib/lib.${libraryName}.d.ts`),
    )
    .split(path.sep)
    .join('/');
  await writeFixtureFiles(fixture, {
    [`${packageDirectory}/package.json`]: JSON.stringify({
      name: `@typescript/lib-${libraryName}`,
      version: '1.0.0',
      types: isInstalled ? 'index.d.ts' : '../../../library/index.d.ts',
    }),
    [`${directory}/index.d.ts`]: `/// <reference path="${libraryPath}" />\n${declarationBody}`,
  });
}

function sourceEntry(variant: Variant, isLibrary: boolean) {
  if (isLibrary)
    return `${variant === 'source-lib' ? '/// <reference lib="es5" />\n' : ''}export const result: LibraryValue = {n:1};`;
  const prefix =
    variant === 'ordinary'
      ? ''
      : variant === 'similar'
        ? 'not_node_modules/../'
        : 'node_modules/../';
  const target =
    variant === 'root'
      ? 'a/local'
      : variant === 'declaration'
        ? 'b/types'
        : 'b/index';
  return `import { value } from "../${prefix}${target}${variant === 'nodenext' ? '.js' : ''}"; export const result = value;`;
}

async function createFixture(
  variant: Variant,
  checker = 'tsgo',
  isExplicit = false,
) {
  const isLibrary = variant === 'library' || variant === 'source-lib';
  const fixture = await createSemanticRepairFixture({
    'package.json': privatePackageJson('external-input-workspace'),
    'pnpm-workspace.yaml': 'packages:\n  - a\n  - b\n  - c\n',
    'limina.config.mjs': 'export default {};',
    'a/package.json': privatePackageJson('@example/a'),
    'b/package.json': privatePackageJson('@example/b'),
    'c/package.json': privatePackageJson('@example/c'),
    'c/tsconfig.json': tsconfigJson(),
    'c/index.ts': 'export const independent = 1;',
    'a/tsconfig.json': tsconfigJson(
      {
        ...(isLibrary && { libReplacement: true }),
        ...(variant === 'source-lib' && { lib: [] }),
        ...(variant === 'noResolve' && { noResolve: true }),
        ...(variant === 'nodenext' && {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
        }),
      },
      ['index.ts', ...(variant === 'root' ? ['local.ts'] : [])],
      isExplicit
        ? implicitReference(
            '../b/tsconfig.json',
            'External input implementation prerequisite',
          )
        : undefined,
    ),
    'a/index.ts': sourceEntry(variant, isLibrary),
    'a/local.ts': 'export const value = 1;',
    'b/tsconfig.json': tsconfigJson(),
    'b/index.ts':
      'export const value = 1; export interface Value { n: number }',
    'b/types.d.ts': 'export declare const value: number;',
  });
  await mkdir(fixture.path('node_modules/@typescript'), { recursive: true });
  await symlink(
    nativeRoot,
    fixture.path('node_modules/@typescript/native-preview'),
    'junction',
  );
  if (isLibrary) {
    await writeLibraryReplacement(
      fixture,
      'es5',
      "import type { Value } from '../../b/index'; declare global { interface LibraryValue extends Value {} }",
    );
  }
  return {
    ...fixture,
    config: withFixtureGovernanceRoot({
      rootDir: fixture.root,
      configPath: fixture.path('limina.config.mjs'),
      cache: false,
      scope: {
        checkers: {
          [checker]: {
            include: ['a/tsconfig.json', 'b/tsconfig.json', 'c/tsconfig.json'],
          },
        },
      },
    }),
  };
}

type QualificationFixture = Awaited<ReturnType<typeof createFixture>>;

async function withFixture<Result>(
  variant: Variant,
  run: (fixture: QualificationFixture) => Promise<Result>,
  checker = 'tsgo',
  isExplicit = false,
): Promise<Result> {
  const fixture = await createFixture(variant, checker, isExplicit);
  try {
    return await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

function runBuild(root: string, entry: string, checker = 'tsgo') {
  return spawnSync(
    process.execPath,
    [
      checker === 'tsgo'
        ? path.join(nativeRoot, 'bin/tsgo')
        : require.resolve('typescript/bin/tsc'),
      '-b',
      entry,
      '--force',
      '--pretty',
      'false',
    ],
    { cwd: root, encoding: 'utf8', timeout: 15_000 },
  );
}

function build(root: string, entry: string, checker = 'tsgo') {
  const result = runBuild(root, entry, checker);
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

async function addNormalDependency(
  fixture: QualificationFixture,
  mode = 'Bundler',
  hasJavaScriptInput = false,
) {
  await writeFixtureFiles(fixture, {
    'node_modules/external/package.json': JSON.stringify({
      name: 'external',
      version: '1.0.0',
      types: 'index.d.cts',
    }),
    'node_modules/external/index.d.cts':
      'export type { Value } from "./types.cts";',
    'node_modules/external/types.cts': `${hasJavaScriptInput ? 'import "../../b/extra.js";' : ''} export interface Value { n: number }`,
    'a/index.ts':
      'import type { Value } from "external"; export const result: Value = { n: 1 };',
    'a/tsconfig.json': tsconfigJson({
      moduleResolution: mode,
      module: mode === 'NodeNext' ? 'NodeNext' : 'ESNext',
      ...(hasJavaScriptInput && { allowJs: true, maxNodeModuleJsDepth: 0 }),
    }),
    ...(hasJavaScriptInput && { 'b/extra.js': 'export const extra = 1;' }),
  });
}

async function createCacheCheckerFixture(isCompatible: boolean) {
  const fixture = await createFixture('path');
  const packageManager = 'pnpm@12.10.1';
  try {
    if (isCompatible) await addNormalDependency(fixture);
    else
      await writeFixtureFiles(fixture, {
        'a/index.ts':
          'import { value } from "../node_modules/../b/index"; export const result: string = value;',
      });
    const url = (name: string) =>
      new URL(`../${name}.ts`, import.meta.url).href;
    const runner = fixture.path('cache-runner.mjs');
    await writeFixtureFiles(fixture, {
      'package.json': privatePackageJson('fixture', { packageManager }),
      'pnpm-lock.yaml':
        "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  a: {}\n  b: {}\n  c: {}\n",
      'node_modules/.modules.yaml': `packageManager: ${packageManager}\n`,
      'limina.config.mjs':
        'export default {scope:{checkers:{tsgo:{include:["a/tsconfig.json","b/tsconfig.json","c/tsconfig.json"]}}}};',
      'cache-runner.mjs': `
import {loadConfig} from ${JSON.stringify(url('config/loader'))};
import {LiminaPreflightManager} from ${JSON.stringify(url('preflight/manager'))};
import {ExecutionAdmission} from ${JSON.stringify(url('typecheck/admission/execution-admission'))};
import {executeAuthorizedTypecheck} from ${JSON.stringify(url('typecheck/checker/typecheck-execution'))};
import {createCheckerTarget,createDefaultRunner} from ${JSON.stringify(url('typecheck/targets'))};
const config=await loadConfig({configPath:${JSON.stringify(fixture.path('limina.config.mjs'))}});
const events=[];
const preflight=new LiminaPreflightManager({config,analysisCache:true,metrics:{record:e=>events.push(e)}});
try {
  const graph=(await preflight.ensureGeneratedArtifactsMaterialized()).graph;
  const checker=graph.checkers.find(c=>c.name==='tsgo');
  const source=${JSON.stringify(fixture.path('a/tsconfig.json'))};
  const target=createCheckerTarget({checker,configPath:graph.sourceToBuild.get('tsgo').get(source).path,executionKind:'build',projectRootDir:config.rootDir,sourceConfigPath:source});
  const admission=new ExecutionAdmission(preflight,graph,[target]);
  let launches=0;
  const outcome=await executeAuthorizedTypecheck({admission: admission},target,(target,options)=>{launches++;return createDefaultRunner({stdio:'ignore'})(target,options);});
  const memoryHit=await preflight.ensureGeneratedGraph()===graph;
  await preflight.publishAnalysisCache();
  console.log(JSON.stringify({events,outcome,launches,memoryHit}));
} finally {preflight.dispose();}
`,
    });
    const loader = pathToFileURL(require.resolve('tsx')).href;
    return {
      ...fixture,
      run(): CacheRunnerResult {
        const output = execFileSync(
          process.execPath,
          ['--import', loader, runner],
          { encoding: 'utf8', timeout: 20_000 },
        );
        return JSON.parse(output.trim()) as CacheRunnerResult;
      },
    };
  } catch (error) {
    await fixture.cleanup();
    throw error;
  }
}

type CacheCheckerFixture = Awaited<
  ReturnType<typeof createCacheCheckerFixture>
>;

async function withCacheCheckerFixture<Result>(
  isCompatible: boolean,
  run: (fixture: CacheCheckerFixture) => Promise<Result>,
): Promise<Result> {
  const fixture = await createCacheCheckerFixture(isCompatible);
  try {
    return await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

async function replaceFixtureNativePackage(
  fixture: CacheCheckerFixture,
  { hasNativeApi = true }: { hasNativeApi?: boolean } = {},
): Promise<string> {
  const alternate = fixture.path('.toolchain/native');
  await cp(nativeRoot, alternate, { recursive: true, dereference: true });
  const manifestPath = path.join(alternate, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.version = '7.0.0-dev.99999999.1';
  if (!hasNativeApi) delete manifest.exports['./unstable/sync'];
  await writeFile(manifestPath, JSON.stringify(manifest));
  const platform = `@typescript/native-preview-${process.platform}-${process.arch}`;
  const nativeRequire = createRequire(path.join(nativeRoot, 'package.json'));
  const platformManifest = nativeRequire.resolve(`${platform}/package.json`);
  await symlink(
    path.dirname(platformManifest),
    fixture.path('node_modules', platform),
    'junction',
  );
  await rm(fixture.path('node_modules/@typescript/native-preview'));
  await symlink(
    alternate,
    fixture.path('node_modules/@typescript/native-preview'),
    'junction',
  );
  return alternate;
}

async function managedBuild(
  fixture: QualificationFixture,
  checkerName = 'tsgo',
  selected = ['a', 'c'],
  isOutputBuild = false,
) {
  const preflight = new LiminaPreflightManager({ config: fixture.config });
  try {
    const graph = (await preflight.ensureGeneratedArtifactsMaterialized())
      .graph;
    const before = JSON.stringify(graph.dependencyAnalysis);
    const checker = graph.checkers.find((item) => item.name === checkerName)!;
    const configMap = isOutputBuild
      ? graph.configToOutputBuild.get(checkerName)!
      : graph.sourceToBuild.get(checkerName)!;
    const targets = selected.map((name) => {
      const sourceConfigPath = fixture.path(name, 'tsconfig.json');
      return createCheckerTarget({
        checker,
        configPath: configMap.get(sourceConfigPath)!.path,
        executionKind: 'build',
        projectRootDir: fixture.root,
        sourceConfigPath,
      });
    });
    const started: string[] = [];
    const run = createDefaultRunner({ stdio: 'ignore' });
    const result = await executeCheckerBuildTargets({
      allCheckers: graph.checkers,
      config: fixture.config,
      flowDepth: 0,
      generatedGraph: graph,
      label: 'external-library compatibility',
      preflight,
      projectRootDir: fixture.root,
      targets,
      watch: undefined,
      workspaceContext: await preflight.ensureWorkspaceValidated(),
      runnerOptions: {
        config: fixture.config,
        report: { defer: true },
        runner: (target, runnerOptions) => {
          started.push(target.sourceConfigPath!);
          return run(target, runnerOptions);
        },
      },
    });
    expect(JSON.stringify(graph.dependencyAnalysis)).toBe(before);
    return { graph, result, started };
  } finally {
    preflight.dispose();
  }
}

type ManagedBuildOutcome = Awaited<ReturnType<typeof managedBuild>>;

function expectNoAdmissionRejection(result: ManagedBuildOutcome['result']) {
  expect(
    result.targetOutcomes.every((item) => item.status !== 'admission-rejected'),
  ).toBe(true);
}

function expectAdmittedBuild(
  { result, started }: ManagedBuildOutcome,
  shouldPass: boolean,
) {
  expect(started).toHaveLength(2);
  expectNoAdmissionRejection(result);
  expect(result.passed).toBe(shouldPass);
}

function expectCleanBuild({ result, started }: ManagedBuildOutcome) {
  expect(started).toHaveLength(2);
  expect(result.passed).toBe(true);
  expect(result.failedTargets).toEqual([]);
}

function expectCandidateReference(
  graph: ManagedBuildOutcome['graph'],
  fixture: QualificationFixture,
  from: string,
  to: string,
) {
  expect(graph.dependencyAnalysis?.candidate?.references).toContainEqual({
    from: fixture.path(from, 'tsconfig.json'),
    to: fixture.path(to, 'tsconfig.json'),
  });
}

function expectGraphBuild(run: CacheRunnerResult) {
  expect(run.events).toContainEqual(
    expect.objectContaining({ kind: 'graphBuilds', count: 1 }),
  );
}

function expectRestoredContexts(run: CacheRunnerResult) {
  expect(
    run.events.find((event) => event.kind === 'restoredContexts')?.count,
  ).toBeGreaterThan(0);
}

describe('external-library semantic authority and Checker execution', () => {
  it('generates declaration-provider references for governed targets reached via external-library paths', async () => {
    await withFixture('path', async (fixture) => {
      const graph = await prepareAndMaterializeGeneratedTsconfigGraph(
        fixture.config,
      );
      expect(
        graph.dependencyEdges.map((edge) => [
          edge.fromConfigPath,
          edge.toConfigPath,
        ]),
      ).toEqual([
        [fixture.path('a/tsconfig.json'), fixture.path('b/tsconfig.json')],
      ]);
      expect(graph.sourceToDts.get('tsgo')?.size).toBe(3);
    });
  });

  it('executes ordinary implementation consumption inside node_modules', async () => {
    await withFixture('path', async (fixture) => {
      await writeFixtureFiles(fixture, {
        'node_modules/external/index.ts': 'export const value = 1;',
        'a/index.ts':
          'import {value} from "../node_modules/external/index"; export const result = value;',
      });
      const outcome = await managedBuild(fixture);
      expect(outcome.graph.dependencyEdges).toEqual([]);
      expectCleanBuild(outcome);
      build(fixture.root, outcome.graph.checkerEntries.get('tsgo')!);
    });
  });

  it.each(['Bundler', 'NodeNext'])(
    'executes declaration-to-implementation imports without a Native observer: %s',
    async (mode) => {
      await withFixture('path', async (fixture) => {
        await addNormalDependency(fixture, mode);
        expectCleanBuild(await managedBuild(fixture));
      });
    },
  );

  it('delegates downstream JavaScript loading differences to tsgo', async () => {
    await withFixture('path', async (fixture) => {
      await addNormalDependency(fixture, 'Bundler', true);
      expectAdmittedBuild(await managedBuild(fixture), true);
    });
  });

  it('executes referenced projects without requiring Native API redirection proof', async () => {
    await withFixture('path', async (fixture) => {
      await addNormalDependency(fixture);
      const config = JSON.parse(
        await readFile(fixture.path('a/tsconfig.json'), 'utf8'),
      );
      config.liminaOptions = implicitReference('../b/tsconfig.json');
      await writeFile(fixture.path('a/tsconfig.json'), JSON.stringify(config));
      const { graph, result, started } = await managedBuild(fixture);
      expect(started).toHaveLength(2);
      expect(result.passed).toBe(true);
      expectCandidateReference(graph, fixture, 'a', 'b');
    });
  });

  it('leaves an installed output library to tsgo without inferring a reference', async () => {
    await withFixture('path', async (fixture) => {
      const outputCompilerOptions = {
        target: 'ES2020',
        lib: undefined,
        libReplacement: true,
      };
      await writeFixtureFiles(fixture, {
        'a/index.ts': 'export const result = 1;',
        'a/tsconfig.json': tsconfigJson(outputCompilerOptions, ['index.ts'], {
          outputs: { outDir: './dist', target: 'ES2022' },
        }),
      });
      await writeLibraryReplacement(
        fixture,
        'es2022',
        "import '../../../../b/index';",
        true,
      );
      const outcome = await managedBuild(fixture, 'tsgo', ['a'], true);
      expect(outcome.graph.dependencyEdges).toEqual([]);
      expect(outcome.started).toEqual([fixture.path('a/tsconfig.json')]);
      expectNoAdmissionRejection(outcome.result);
      expect(outcome.result.passed).toBe(false);
      const output = outcome.graph.configToOutputBuild
        .get('tsgo')!
        .get(fixture.path('a/tsconfig.json'))!;
      const direct = runBuild(fixture.root, output.path);
      expect(direct.stdout + direct.stderr).toContain('TS6307');
      // The identical source succeeds when it has no output projection.
      await writeFile(
        fixture.path('a/tsconfig.json'),
        tsconfigJson(outputCompilerOptions),
      );
      const graph = await prepareAndMaterializeGeneratedTsconfigGraph(
        fixture.config,
      );
      build(fixture.root, graph.checkerEntries.get('tsgo')!);
    });
  });

  it.each<Variant>(['path', 'nodenext', 'library', 'source-lib'])(
    'infers references for governed external-library inputs so tsgo builds cleanly: %s',
    async (variant) => {
      await withFixture(variant, async (fixture) => {
        const outcome = await managedBuild(fixture);
        expect(
          outcome.graph.dependencyEdges.map((edge) => [
            edge.fromConfigPath,
            edge.toConfigPath,
          ]),
        ).toEqual([
          [fixture.path('a/tsconfig.json'), fixture.path('b/tsconfig.json')],
        ]);
        expect(outcome.result.results).toHaveLength(2);
        expectCleanBuild(outcome);
        build(fixture.root, outcome.graph.checkerEntries.get('tsgo')!);
      });
    },
  );

  it.each<Variant>(['path', 'library'])(
    'preserves explicit prerequisites alongside inferred governed edges while executing tsgo: %s',
    async (variant) => {
      await withFixture(
        variant,
        async (fixture) => {
          const { graph, result, started } = await managedBuild(fixture);
          expect(
            graph.dependencyEdges.map((edge) => [
              edge.fromConfigPath,
              edge.toConfigPath,
            ]),
          ).toEqual([
            [fixture.path('a/tsconfig.json'), fixture.path('b/tsconfig.json')],
          ]);
          expectCandidateReference(graph, fixture, 'a', 'b');
          expect(started).toHaveLength(2);
          expect(result.passed).toBe(true);
          build(fixture.root, graph.checkerEntries.get('tsgo')!);
        },
        'tsgo',
        true,
      );
    },
  );

  it.each([true, false])(
    'infers references for governed implicit JSX targets during tsgo execution (escaping: %s)',
    async (isEscaping) => {
      await withFixture('path', async (fixture) => {
        await writeFixtureFiles(fixture, {
          'a/tsconfig.json': tsconfigJson(
            {
              jsx: 'react-jsx',
              jsxImportSource: isEscaping ? '../node_modules/../b' : '../b',
            },
            ['index.tsx'],
          ),
          'a/index.tsx': 'export const element = <div/>;',
          'b/jsx-runtime.ts':
            'export namespace JSX { export interface IntrinsicElements { div: {} } } export function jsx() { return 1; } export const jsxs = jsx;',
          'b/tsconfig.json': tsconfigJson({}, ['index.ts', 'jsx-runtime.ts']),
        });
        expectCleanBuild(await managedBuild(fixture));
      });
    },
  );

  it.each([true, false])(
    'infers references for governed targets reached through an uncovered declaration (escaping: %s)',
    async (isEscaping) => {
      await withFixture('path', async (fixture) => {
        const prefix = isEscaping ? '../node_modules/../b' : '../b';
        await writeFixtureFiles(fixture, {
          'a/index.ts': `import type {Value} from "${prefix}/types"; export const result: Value = {n:1};`,
          'b/types.d.ts': 'export type {Value} from "./index";',
        });
        expectCleanBuild(await managedBuild(fixture));
      });
    },
  );

  it('builds governed external-library references with tsc as well', async () => {
    await withFixture(
      'path',
      async (fixture) => {
        const { graph, result, started } = await managedBuild(fixture, 'tsc');
        expect(
          graph.dependencyEdges.map((edge) => [
            edge.fromConfigPath,
            edge.toConfigPath,
          ]),
        ).toEqual([
          [fixture.path('a/tsconfig.json'), fixture.path('b/tsconfig.json')],
        ]);
        expect(result.passed).toBe(true);
        expect(started).toHaveLength(2);
      },
      'tsc',
    );
  });

  it.each<Variant>(['declaration', 'root', 'noResolve', 'ordinary', 'similar'])(
    'preserves independent absence evidence: %s',
    async (variant) => {
      await withFixture(variant, async (fixture) => {
        expectAdmittedBuild(
          await managedBuild(fixture),
          variant !== 'noResolve',
        );
      });
    },
  );

  it('rejects a reference cycle formed between an inferred governed external edge and an explicit implicitRef', async () => {
    await withFixture('path', async (fixture) => {
      await writeFile(
        fixture.path('b/tsconfig.json'),
        tsconfigJson({}, ['index.ts'], implicitReference('../a/tsconfig.json')),
      );
      await expect(managedBuild(fixture, 'tsgo', ['b', 'c'])).rejects.toThrow(
        /Generated project reference cycle/u,
      );
    });
  });

  it.each([false, true])(
    'restores host facts and invalidates them after the tsgo executor changes (succeeds: %s)',
    async (isCompatible) => {
      await withCacheCheckerFixture(isCompatible, async (fixture) => {
        const cold = fixture.run();
        const restored = fixture.run();
        expectGraphBuild(cold);
        expectGraphBuild(restored);
        expectRestoredContexts(restored);
        // Change only a fixture-owned tool identity; do not mutate the shared installation.
        await replaceFixtureNativePackage(fixture);
        const changed = fixture.run();
        expect(
          changed.events
            .filter((event) => event.kind === 'restoredContexts')
            .reduce((sum, event) => sum + (event.count ?? 0), 0),
        ).toBe(0);
        expectGraphBuild(changed);
        for (const result of [cold, restored, changed]) {
          expect(result.launches).toBe(1);
          expect(result.memoryHit).toBe(true);
          expect(result.outcome.status).toEqual(expect.any(Number));
          if (isCompatible) expect(result.outcome.status).toBe(0);
          else expect(result.outcome.status).not.toBe(0);
        }
      });
    },
    60_000,
  );

  it('restores host facts without the Native API when an unused observer changes', async () => {
    await withCacheCheckerFixture(true, async (fixture) => {
      const alternate = await replaceFixtureNativePackage(fixture, {
        hasNativeApi: false,
      });
      const cold = fixture.run();
      expectGraphBuild(cold);
      await writeFile(
        path.join(alternate, 'dist/unused-observer.js'),
        'throw new Error("must not load observer");',
      );
      const restored = fixture.run();
      expectGraphBuild(restored);
      expectRestoredContexts(restored);
      for (const result of [cold, restored]) {
        expect(result.launches).toBe(1);
        expect(result.outcome.status).toBe(0);
      }
    });
  }, 60_000);
});
