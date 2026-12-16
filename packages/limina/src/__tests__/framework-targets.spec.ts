import type { ResolvedLiminaConfig } from '#config/runner';
import type {
  FrameworkCapabilityDescriptor,
  GeneratedTsconfigGraphResult,
  GovernedSourceUnit,
} from '#core/build-graph/runner';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { createCheckerFailureIssues } from '../commands/checker-failure-issues';
import { runCheckerTypecheck } from '../commands/typecheck';
import {
  collectFrameworkExecutionInputs,
  frameworkExecutionInputs,
} from '../core/analysis-cache/framework-execution-inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { emptyConfigModules } from '../core/analysis-cache/snapshot-records';
import { createImportAnalysisContext } from '../core/import-analysis/context';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import type {
  TaskProgressItem,
  TaskProgressReporter,
} from '../execution/progress';
import { LiminaPreflightManager } from '../preflight';
import {
  collectFrameworkCapabilityDescriptors,
  collectFrameworkTargetPreflightFailures,
  createDefaultRunner,
  createFrameworkCheckerTarget,
  createFrameworkCheckerTargets,
  type TypecheckTarget,
} from '../typecheck/targets';
import { createEmptyFixtureArtifactPlan } from './helpers/artifact-plan';
import { createTemporaryDirectory, writeText } from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

type LeafName = 'a' | 'b';
type FrameworkFamily = FrameworkCapabilityDescriptor['family'];
type PackageResolver = NonNullable<
  Parameters<
    typeof collectFrameworkTargetPreflightFailures
  >[0]['resolvePackage']
>;

const requireFromTest = createRequire(import.meta.url);
const cleanupTasks: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanupTasks.splice(0).map((cleanup) => cleanup()));
});

async function writeFiles(
  fixturePath: (...segments: string[]) => string,
  files: Record<string, string>,
): Promise<void> {
  await Promise.all(
    Object.entries(files).map(([relativePath, value]) =>
      writeText(fixturePath(...relativePath.split('/')), value),
    ),
  );
}

async function readJsonFile<Value>(filePath: string): Promise<Value> {
  return JSON.parse(await readFile(filePath, 'utf8')) as Value;
}

function expectContainsAll(text: string, fragments: readonly string[]): void {
  for (const fragment of fragments) expect(text).toContain(fragment);
}

async function createFixture() {
  const rootDirectory = await createTemporaryDirectory(
    'limina-framework-target-',
  );
  cleanupTasks.push(() => rm(rootDirectory, { force: true, recursive: true }));
  const fixturePath = createFixturePathResolver(rootDirectory);
  await writeFiles(fixturePath, {
    'limina.config.mjs': 'export default {};\n',
    'package.json': '{"name":"fixture","private":true}\n',
    'packages/a/package.json': '{"name":"@fixture/a","private":true}\n',
    'packages/a/tsconfig.json': '{"include":["src/**/*"]}\n',
    'packages/b/package.json': '{"name":"@fixture/b","private":true}\n',
    'packages/b/tsconfig.json': '{"include":["src/**/*"]}\n',
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
  });
  const leafDescriptor = (
    leaf: LeafName,
    family: FrameworkFamily,
    packageRootLeaf: LeafName = leaf,
  ): FrameworkCapabilityDescriptor => ({
    family,
    packageRootDir: fixturePath('packages', packageRootLeaf),
    sourceConfigPath: fixturePath('packages', leaf, 'tsconfig.json'),
  });
  const leafTarget = (
    leaf: LeafName,
    family: FrameworkFamily,
    options: { portableWorkspaceRoot?: boolean } = {},
  ): TypecheckTarget =>
    createFrameworkCheckerTarget({
      descriptor: leafDescriptor(leaf, family),
      workspaceRootDir: options.portableWorkspaceRoot
        ? toPortablePath(rootDirectory)
        : rootDirectory,
    });
  const createGraph = (options: {
    checkers?: GeneratedTsconfigGraphResult['checkers'];
    descriptorsByChecker: Record<string, FrameworkCapabilityDescriptor[]>;
    namespace?: ReturnType<typeof createLiminaArtifactNamespace>;
  }): GeneratedTsconfigGraphResult => {
    const namespace =
      options.namespace ??
      createLiminaArtifactNamespace({ generation: 0, rootDir: rootDirectory });
    const governedSources = new Map<string, Map<string, GovernedSourceUnit>>();
    for (const [checkerName, descriptors] of Object.entries(
      options.descriptorsByChecker,
    )) {
      const units = new Map<string, GovernedSourceUnit>();
      for (const descriptor of descriptors) {
        const current = units.get(descriptor.sourceConfigPath);
        units.set(descriptor.sourceConfigPath, {
          buildProjection: {
            buildConfigPath: descriptor.sourceConfigPath,
            kind: 'transparent-solution',
          },
          configPath: descriptor.sourceConfigPath,
          context: { checkerPresets: ['tsc'], extensions: [] },
          declarationFileNames: [],
          declarationReferences: new Set(),
          frameworkCapabilities: [
            ...(current?.frameworkCapabilities ?? []),
            descriptor,
          ],
          ownedFileNames: [],
          packageRootDir: descriptor.packageRootDir,
          primaryCheckerName: 'tsc',
          semanticAuthority: {
            family: 'typescript',
            kind: 'locked',
            source: 'explicit',
          },
        });
      }
      governedSources.set(checkerName, units);
    }
    return {
      artifactPlan: createEmptyFixtureArtifactPlan(namespace),
      changed: false,
      checkerEntries: new Map(),
      checkers: options.checkers ?? [],
      dependencyEdges: [],
      governedSources,
      purpose: 'complete',
    } as unknown as GeneratedTsconfigGraphResult;
  };
  const createTargets = (
    generatedGraph: GeneratedTsconfigGraphResult,
    options: {
      config?: ResolvedLiminaConfig;
      portableWorkspaceRoot?: boolean;
    } = {},
  ) =>
    createFrameworkCheckerTargets({
      ...(options.config !== undefined && { config: options.config }),
      generatedGraph,
      workspaceRootDir: options.portableWorkspaceRoot
        ? toPortablePath(rootDirectory)
        : rootDirectory,
    });
  return {
    config: withFixtureGovernanceRoot({
      configPath: fixturePath('limina.config.mjs'),
      rootDir: rootDirectory,
    }),
    createGraph,
    createTargets,
    leafDescriptor,
    leafTarget,
    path: fixturePath,
    rootDir: rootDirectory,
  };
}

type FrameworkTargetFixture = Awaited<ReturnType<typeof createFixture>>;

function createProgressRecorder(): {
  events: string[];
  reporter: TaskProgressReporter;
} {
  const events: string[] = [];
  const createItem = (name: string): TaskProgressItem => ({
    fail: () => {
      events.push(`fail:${name}`);
    },
    pass: () => {
      events.push(`pass:${name}`);
    },
    skip: () => {
      events.push(`skip:${name}`);
    },
    start: () => {
      events.push(`start:${name}`);
    },
  });
  return {
    events,
    reporter: {
      planItem: (name) => {
        events.push(`plan:${name}`);
        return createItem(name);
      },
      planItems: (names) => names.map(createItem),
      startItem: (name) => {
        const item = createItem(name);
        item.start();
        return item;
      },
    },
  };
}

describe('framework checker targets', () => {
  it('verifies the minimum supported framework checker CLI contracts', async () => {
    const astroManifestPath = requireFromTest.resolve(
      'astro-v7-min/package.json',
    );
    const astroCheckPath = path.join(
      path.dirname(astroManifestPath),
      'dist/cli/check/index.js',
    );
    const svelteCheckManifestPath = requireFromTest.resolve(
      'svelte-check-v4-min/package.json',
    );
    const svelteManifestPath = requireFromTest.resolve(
      'svelte-v4-min/package.json',
    );
    const [
      astroManifest,
      astroCheckSource,
      svelteCheckManifest,
      svelteManifest,
    ] = await Promise.all([
      readJsonFile<{ version: string }>(astroManifestPath),
      readFile(astroCheckPath, 'utf8'),
      readJsonFile<{ bin: string; version: string }>(svelteCheckManifestPath),
      readJsonFile<{ version: string }>(svelteManifestPath),
    ]);
    const svelteHelp = spawnSync(
      process.execPath,
      [
        path.join(
          path.dirname(svelteCheckManifestPath),
          svelteCheckManifest.bin,
        ),
        '--help',
      ],
      { encoding: 'utf8' },
    );

    expect(astroManifest.version).toBe('7.0.0');
    expectContainsAll(astroCheckSource, [
      'if (!flags.noSync && !flags.help)',
      '"@astrojs/check"',
      '["typescript"]',
    ]);
    expect(svelteCheckManifest.version).toBe('4.0.0');
    expect(svelteManifest.version).toBe('4.0.0');
    expect(svelteHelp.status).toBe(0);
    expectContainsAll(svelteHelp.stdout, [
      '--workspace',
      '--tsconfig',
      '--diagnostic-sources',
    ]);
  });

  it.each(['physical', 'projected'] as const)(
    'revalidates %s framework execution inputs, including JSDoc dependencies and root drift',
    async (mode) => {
      const isProjected = mode === 'projected';
      const fixture = await createFixture();
      const descriptor = fixture.leafDescriptor(
        'a',
        isProjected ? 'svelte' : 'astro',
      );
      const graph = fixture.createGraph({
        descriptorsByChecker: { tsc: [descriptor] },
      });
      const source = graph.governedSources
        .get('tsc')!
        .get(descriptor.sourceConfigPath)!;
      if (!isProjected)
        source.semanticAuthority = {
          family: 'astro',
          kind: 'locked',
          source: 'explicit',
        };
      const root = fixture.path('packages/a/src/main.ts');
      const bridge = fixture.path('packages/a/src/bridge.js');
      const types = fixture.path('packages/a/src/only.d.ts');
      const imported = fixture.path('packages/a/src/imported.json');
      const unused = fixture.path('packages/a/src/manifest.json');
      await writeText(
        root,
        isProjected
          ? 'import "./bridge.js"; import "./imported.json";'
          : 'import "./bridge.js";',
      );
      const script = '/** @type {import("./only.js").T} */ export let item;';
      await writeText(bridge, isProjected ? 'export {};' : script);
      await writeText(types, 'export type T = 1;');
      const analysis = createImportAnalysisContext();
      const options = {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        noLib: true,
        types: [],
        allowJs: true,
        resolveJsonModule: true,
      };
      const resident = new ResidentAnalysis(() => {});
      const virtualFiles = new Map([
        [bridge, script],
        [imported, '{"value":1}'],
        [unused, '{"generation":1}'],
      ]);
      const collect = (
        duringCollection?: () => void,
        cache?: NativeAnalysisCache,
      ) => {
        collectFrameworkExecutionInputs(
          {
            analysis,
            cache,
            source,
            project: {
              ...source,
              checkerName: source.primaryCheckerName,
              configClosure: [],
              dtsConfigPath: fixture.path('packages/a/dts.json'),
              fileNames: [root],
              graphRules: [],
              outputConfigPath: fixture.path('packages/a/output.json'),
              outputOptions: null,
              outputReferences: new Set(),
              options,
              references: new Set(),
              sourceConfigReferences: [],
              executionConfig: isProjected
                ? {
                    configPath: fixture.path('packages/a/check.json'),
                    options,
                    references: [],
                    virtualFiles,
                  }
                : undefined,
            },
          },
          () => {
            duringCollection?.();
            return { dependencies: [], observations: [] };
          },
        );
        return frameworkExecutionInputs(source);
      };
      const request = ({ canReuse = true, complete = true } = {}) => {
        const observer = new AnalysisObserver('check', performance.now());
        const cache = new NativeAnalysisCache('overlay', undefined, {
          configVersion: 'fixture',
          configModules: { ...emptyConfigModules(), complete },
          allowResidentReuse: canReuse,
        });
        const inputs = resident.run(() =>
          runWithProfile(observer, () => collect(undefined, cache)),
        );
        const wasCreated = observer
          .snapshot()
          .work.some(
            (work) => work.op === 'framework-execution-input-program-create',
          );
        return { inputs, wasCreated };
      };
      try {
        const fresh = request();
        expect(fresh.wasCreated).toBe(true);
        virtualFiles.set(unused, '{"generation":2}');
        const { inputs, wasCreated } = request();
        expect(inputs.snapshot()).toEqual(fresh.inputs.snapshot());
        expect(wasCreated).toBe(false);
        expect(request({ canReuse: false }).wasCreated).toBe(true);
        expect(request({ complete: false }).wasCreated).toBe(true);
        if (isProjected) {
          virtualFiles.set(imported, '{"value":2}');
          expect(request().wasCreated).toBe(true);
          const shadow = fixture.path('packages/a/src/only.ts');
          virtualFiles.set(shadow, 'export type T = 7;');
          const shadowed = request();
          expect(shadowed.wasCreated).toBe(true);
          virtualFiles.delete(shadow);
          expect(request().wasCreated).toBe(true);
          await writeText(bridge, 'export const other = true;');
        }
        await inputs.assertStable();
        await writeText(types, 'export type T = 2;');
        await expect(inputs.assertStable()).rejects.toMatchObject({
          name: 'AnalysisInputDriftError',
          inputPath: types,
        });
        expect(request().wasCreated).toBe(true);
        const replacement = fixture.path('packages/a/src/replacement.d.ts');
        await writeText(replacement, 'export type T = 3;');
        const nextScript = 'import "./replacement.js";';
        if (isProjected) virtualFiles.set(bridge, nextScript);
        else await writeText(bridge, nextScript);
        const updated = request();
        expect(updated.wasCreated).toBe(true);
        await writeText(types, 'export type T = 4;');
        await updated.inputs.assertStable();
        const candidate = fixture.path('packages/a/src/replacement.ts');
        await writeText(candidate, 'export type T = 5;');
        expect(request().wasCreated).toBe(true);
        const promoted = request();
        expect(promoted.wasCreated).toBe(false);
        await writeText(candidate, 'export type T = 6;');
        await expect(promoted.inputs.assertStable()).rejects.toMatchObject({
          name: 'AnalysisInputDriftError',
          inputPath: candidate,
        });
        expect(() => collect(() => writeFileSync(root, 'export {};'))).toThrow(
          expect.objectContaining({
            name: 'AnalysisInputDriftError',
            inputPath: root,
          }),
        );
      } finally {
        analysis.dispose?.();
      }
    },
  );

  it('deduplicates descriptors and creates separate Astro and Svelte targets for one config', async () => {
    const fixture = await createFixture();
    const astro = fixture.leafDescriptor('a', 'astro');
    const svelte = fixture.leafDescriptor('a', 'svelte');
    const graph = fixture.createGraph({
      descriptorsByChecker: { first: [astro, svelte], second: [astro, svelte] },
    });

    expect(collectFrameworkCapabilityDescriptors(graph)).toEqual([
      astro,
      svelte,
    ]);
    const targets = fixture.createTargets(graph, {
      portableWorkspaceRoot: true,
    });
    expect(targets).toHaveLength(2);
    expect(new Set(targets.map((target) => target.id))).toHaveProperty(
      'size',
      2,
    );
    expect(targets.map((target) => target.checkerName)).toEqual([
      'astro',
      'svelte-check',
    ]);
  });

  it('derives framework targets from ownership without re-filtering them by config policy', async () => {
    const fixture = await createFixture();
    const graph = fixture.createGraph({
      descriptorsByChecker: {
        tsc: [
          fixture.leafDescriptor('a', 'svelte'),
          fixture.leafDescriptor('b', 'astro'),
        ],
      },
    });
    const config: ResolvedLiminaConfig = {
      ...fixture.config,
      regions: {
        checkers: {
          astro: { include: ['packages/a/tsconfig.json'] },
          'svelte-check': {
            exclude: ['packages/b/tsconfig.json'],
            include: ['packages/**/tsconfig.json'],
          },
          tsc: { include: ['packages/**/tsconfig.json'] },
        },
        scope: fixture.config.regions?.scope,
      },
    };

    expect(
      fixture
        .createTargets(graph, { config })
        .map((target) => target.checkerName),
    ).toEqual(['svelte-check', 'astro']);
    expect(
      fixture.createTargets(
        fixture.createGraph({ descriptorsByChecker: { tsc: [] } }),
        { config },
      ),
    ).toEqual([]);
  });

  it('keeps framework typecheck targets outside the build checker registry', async () => {
    const fixture = await createFixture();
    const astro = fixture.leafDescriptor('a', 'astro');
    const svelte = fixture.leafDescriptor('a', 'svelte');
    const graph = fixture.createGraph({
      checkers: [],
      descriptorsByChecker: { svelte: [svelte], typescript: [astro, svelte] },
    });

    expect(collectFrameworkCapabilityDescriptors(graph)).toEqual([
      astro,
      svelte,
    ]);
    expect(
      fixture.createTargets(graph).map((target) => target.checkerFamily),
    ).toEqual(['astro', 'svelte']);
  });

  it('keeps same-named leaf configs collision-free and rejects dependency-root drift', async () => {
    const fixture = await createFixture();
    const targets = (['a', 'b'] as const).map((leaf) =>
      fixture.leafTarget(leaf, 'svelte'),
    );
    expect(targets[0]!.id).not.toBe(targets[1]!.id);

    const graph = fixture.createGraph({
      descriptorsByChecker: {
        first: [fixture.leafDescriptor('a', 'svelte')],
        second: [fixture.leafDescriptor('a', 'svelte', 'b')],
      },
    });
    expect(() => collectFrameworkCapabilityDescriptors(graph)).toThrow(
      'dependency root drifted',
    );
  });

  it('uses leaf execution roots and complete non-mutating checker arguments', async () => {
    const fixture = await createFixture();
    const packageRootDirectory = fixture.path('packages', 'a');
    const sourceConfigPath = fixture.path('packages', 'a', 'tsconfig.json');
    const astro = fixture.leafTarget('a', 'astro', {
      portableWorkspaceRoot: true,
    });
    const svelte = fixture.leafTarget('a', 'svelte');

    expect(astro).toMatchObject({
      args: [
        'check',
        '--noSync',
        '--root',
        packageRootDirectory,
        '--tsconfig',
        sourceConfigPath,
      ],
      command: 'astro',
      cwd: packageRootDirectory,
      dependencyRootDir: packageRootDirectory,
      executionRootDir: packageRootDirectory,
      workspaceRootDir: toPortablePath(fixture.rootDir),
    });
    expect(svelte.args).toEqual([
      '--workspace',
      packageRootDirectory,
      '--tsconfig',
      sourceConfigPath,
    ]);
    expect(svelte.args).not.toContain('--diagnostic-sources');
    expect(svelte.args).not.toContain('--incremental');
  });

  it('resolves checker and runtime peers only from each leaf dependency root', async () => {
    const fixture = await createFixture();
    const packageRootDirectory = fixture.path('packages', 'a');
    const resolver = vi.fn(({ packageName, projectRootDir }) =>
      packageName === 'svelte-check' && projectRootDir === packageRootDirectory
        ? packageName
        : undefined,
    );
    const failures = collectFrameworkTargetPreflightFailures({
      resolvePackage: resolver,
      targets: [fixture.leafTarget('a', 'svelte')],
      workspaceRootDir: fixture.rootDir,
    });

    expect(
      new Set(resolver.mock.calls.map(([call]) => call.projectRootDir)),
    ).toEqual(new Set([packageRootDirectory]));
    expect(failures).toHaveLength(1);
    expectContainsAll(failures[0]!.problems.join('\n'), [
      'missing package: svelte',
      'missing package: svelte2tsx',
      'dependency category: checker runtime dependency',
      'pnpm --dir packages/a add -D svelte svelte2tsx typescript',
    ]);
  });

  interface PreflightFailureCase {
    expectedFragments: readonly string[];
    family: FrameworkFamily;
    firstFailureOnly?: boolean;
    leaf: LeafName;
    setup: (
      fixture: FrameworkTargetFixture,
    ) => Promise<PackageResolver | void> | PackageResolver | undefined;
  }

  it('does not require Astro generated types in framework target preflight', async () => {
    const fixture = await createFixture();
    const failures = collectFrameworkTargetPreflightFailures({
      resolvePackage: ({ packageName }) => packageName,
      targets: [fixture.leafTarget('b', 'astro')],
      workspaceRootDir: fixture.rootDir,
    });

    expect(failures).toEqual([]);
  });

  it('uses astro-check and self-hosted package resolution when the leaf package is astro itself', async () => {
    const fixture = await createFixture();
    const selfRoot = fixture.path('packages', 'astro');
    const sourceConfigPath = fixture.path(
      'packages',
      'astro',
      'components',
      'tsconfig.json',
    );
    await writeFiles(fixture.path, {
      'packages/astro/components/tsconfig.json': '{"include":["./*.astro"]}\n',
      'packages/astro/package.json': '{"name":"astro","version":"7.0.0"}\n',
    });
    const target = createFrameworkCheckerTarget({
      descriptor: {
        family: 'astro',
        packageRootDir: selfRoot,
        sourceConfigPath,
      },
      workspaceRootDir: fixture.rootDir,
    });

    expect(target).toMatchObject({
      args: ['--root', selfRoot, '--tsconfig', sourceConfigPath],
      command: 'astro-check',
      cwd: selfRoot,
      dependencyRootDir: selfRoot,
      executionRootDir: selfRoot,
    });

    const missingPeerFailures = collectFrameworkTargetPreflightFailures({
      targets: [target],
      workspaceRootDir: fixture.rootDir,
    });
    expect(missingPeerFailures).toHaveLength(1);
    const missingProblems = missingPeerFailures[0]!.problems.join('\n');
    expect(missingProblems).not.toContain('missing package: astro');
    expectContainsAll(missingProblems, [
      'missing package: @astrojs/check',
      'missing package: typescript',
    ]);

    await writeFiles(fixture.path, {
      'packages/astro/node_modules/@astrojs/check/package.json':
        '{"name":"@astrojs/check","version":"0.9.12"}\n',
      'packages/astro/node_modules/typescript/package.json':
        '{"name":"typescript","version":"6.0.3"}\n',
    });

    expect(
      collectFrameworkTargetPreflightFailures({
        targets: [target],
        workspaceRootDir: fixture.rootDir,
      }),
    ).toEqual([]);
  });

  it.each<[string, PreflightFailureCase]>([
    [
      'reports an unsupported svelte-check from the leaf checker scope',
      {
        expectedFragments: [
          'Unsupported external checker:',
          'installed version: 5.0.0',
          'supported range: >=4.0.0 <5.0.0',
          'checker execution scope: packages/a',
        ],
        family: 'svelte',
        leaf: 'a',
        setup: async (fixture) => {
          const svelteCheckManifest = fixture.path(
            'packages',
            'a',
            'node_modules',
            'svelte-check',
            'package.json',
          );
          await writeText(
            svelteCheckManifest,
            JSON.stringify({ name: 'svelte-check', version: '5.0.0' }),
          );
          return ({ packageName }) =>
            packageName === 'svelte-check' ? svelteCheckManifest : packageName;
        },
      },
    ],
    [
      'classifies missing Astro checker binaries at the leaf root',
      {
        expectedFragments: [
          'missing package: astro',
          'missing package: @astrojs/check',
          'dependency category: checker binary',
          'pnpm --dir packages/a add -D astro @astrojs/check',
        ],
        family: 'astro',
        firstFailureOnly: true,
        leaf: 'a',
        setup:
          () =>
          ({ packageName }) =>
            packageName === 'typescript' ? packageName : undefined,
      },
    ],
    [
      'does not accept framework dependencies inherited from an ancestor root',
      {
        expectedFragments: ['missing package: svelte'],
        family: 'svelte',
        leaf: 'a',
        setup: async (fixture) => {
          const packagePath = requireFromTest.resolve(
            'svelte-v4-min/package.json',
          );
          await mkdir(fixture.path('node_modules'), { recursive: true });
          await symlink(
            path.dirname(packagePath),
            fixture.path('node_modules', 'svelte'),
            'junction',
          );
        },
      },
    ],
  ])(
    '%s',
    async (
      _title,
      { expectedFragments, family, firstFailureOnly, leaf, setup },
    ) => {
      const fixture = await createFixture();
      const resolvePackage = await setup(fixture);
      const failures = collectFrameworkTargetPreflightFailures({
        ...(resolvePackage !== undefined && { resolvePackage }),
        targets: [fixture.leafTarget(leaf, family)],
        workspaceRootDir: fixture.rootDir,
      });
      const problems = firstFailureOnly
        ? failures[0]!.problems.join('\n')
        : failures.flatMap((failure) => failure.problems).join('\n');
      expectContainsAll(problems, expectedFragments);
    },
  );

  it('uses the leaf binary PATH and cwd in the default runner', async () => {
    const fixture = await createFixture();
    const packageRootDirectory = fixture.path('packages', 'a');
    const recordPath = fixture.path('packages', 'a', 'runner-record.json');
    const binaryDirectory = fixture.path(
      'packages',
      'a',
      'node_modules',
      '.bin',
    );
    await writeFiles(fixture.path, {
      'packages/a/node_modules/.bin/svelte-check':
        '#!/usr/bin/env sh\nexec node "$(dirname "$0")/svelte-check.js" "$@"\n',
      'packages/a/node_modules/.bin/svelte-check.cmd':
        '@ECHO OFF\r\nnode "%~dp0svelte-check.js" %*\r\n',
      'packages/a/node_modules/.bin/svelte-check.js': [
        "const { writeFileSync } = require('node:fs');",
        `writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), path: process.env.PATH }));`,
        '',
      ].join('\n'),
    });
    await chmod(path.join(binaryDirectory, 'svelte-check'), 0o755);
    const target = fixture.leafTarget('a', 'svelte');

    const result = await createDefaultRunner({ stdio: 'ignore' })(target);
    const record = await readJsonFile<{
      args: string[];
      cwd: string;
      path: string;
    }>(recordPath);

    expect(result.status).toBe(0);
    expect(toPortablePath(record.cwd)).toBe(
      toPortablePath(packageRootDirectory),
    );
    expect(toPortablePath(record.path.split(path.delimiter)[0]!)).toBe(
      toPortablePath(binaryDirectory),
    );
    expect(record.args).toEqual(target.args);
  });

  it('rejects an unobserved graph without inventing process results or losing progress identities', async () => {
    const fixture = await createFixture();
    const packageRootDirectory = fixture.path('packages', 'a');
    const descriptors = (['astro', 'svelte'] as const).map((family) =>
      fixture.leafDescriptor('a', family),
    );
    let graph!: GeneratedTsconfigGraphResult;
    const preflight = new LiminaPreflightManager({
      config: fixture.config,
      generatedGraphProvider: async () => graph,
    });
    graph = fixture.createGraph({
      descriptorsByChecker: { typescript: descriptors },
      namespace: preflight.artifactNamespace,
    });
    const progress = createProgressRecorder();
    const calls: TypecheckTarget[] = [];

    const result = await runCheckerTypecheck({
      checkerPackageResolver: ({ packageName, projectRootDir }) => {
        expect(projectRootDir).toBe(packageRootDirectory);
        return packageName;
      },
      config: fixture.config,
      cwd: fixture.rootDir,
      generatedGraphProvider: async () => graph,
      preflight,
      progress: progress.reporter,
      runner: async (target) => {
        calls.push(target);
        return { configPath: target.configPath, status: 0 };
      },
    });

    expect(result.passed).toBe(false);
    expect(calls).toHaveLength(0);
    expect(result.targetResults).toHaveLength(0);
    expect(result.failureKind).toBe('execution-admission');
    const issues = createCheckerFailureIssues({
      failedTargets: result.failedTargets,
      failureKind: result.failureKind,
      fallbackReason: 'Execution inputs are unavailable.',
      fix: 'Recollect current execution inputs.',
      projectRootDir: fixture.rootDir,
      task: 'checker:typecheck',
      title: 'Execution admission rejected',
    });
    expect(issues).toHaveLength(2);
    for (const issue of issues) {
      expect(issue).toMatchObject({
        code: 'LIMINA_CHECKER_TYPECHECK_ADMISSION_REJECTED',
        task: 'checker:typecheck',
      });
      expect(issue.evidence?.some((item) => item.label === 'exit code')).toBe(
        false,
      );
    }
    expect(result.targetOutcomes).toHaveLength(2);
    expect(new Set(result.targetOutcomes!.map((item) => item.id)).size).toBe(2);
    expect(
      result.targetOutcomes!.every(
        (item) => item.status === 'admission-rejected',
      ),
    ).toBe(true);
    for (const label of ['astro', 'svelte-check']) {
      const target = `${label}: packages/a/tsconfig.json`;
      expect(progress.events.filter((event) => event.endsWith(target))).toEqual(
        [`plan:${target}`, `start:${target}`, `fail:${target}`],
      );
    }
  });
});
