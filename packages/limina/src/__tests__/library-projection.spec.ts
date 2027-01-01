import { type ChildProcess, execFile } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { assertExecutionLibraryProjections } from '../core/build-graph/library-projection';
import { collectLibrarySelections } from '../core/typescript-semantic/library-selection';
import { LiminaPreflightManager } from '../preflight';
import { runCheckerBuildImpl } from '../typecheck/checker/build-runner';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const roots: string[] = [];
const children = new Map<ChildProcess, Promise<unknown>>();
afterEach(async () => {
  const running = [...children];
  for (const [child] of running) child.kill();
  await Promise.allSettled(running.map(([, completion]) => completion));
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

async function execute(
  executable: string,
  arguments_: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
) {
  const running = execFileAsync(executable, arguments_, options);
  children.set(running.child, running);
  try {
    return await running;
  } finally {
    children.delete(running.child);
  }
}

function fixture(options: Record<string, unknown> = {}) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-libraries-'));
  const root = realpathSync.native(temporary);
  roots.push(root);
  const file = createFixturePathResolver(root);
  const write = (name: string, value: unknown) => {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(
      file(name),
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  };
  write('package.json', {
    name: 'fixture',
    private: true,
    packageManager: 'pnpm@12.10.1',
  });
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  write('node_modules/.modules.yaml', 'packageManager: pnpm@12.10.1\n');
  // Retained replacement declarations are real installed inputs. Restoration
  // requires the same installation coverage as any other loaded package.
  write(
    'pnpm-lock.yaml',
    "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/a: {}\n",
  );
  write(
    'limina.config.mjs',
    'export default {regions:{checkers:{tsc:{include:["tsconfig.json"]}}}};',
  );
  write('tsconfig.json', { files: [], references: [{ path: './packages/a' }] });
  write('packages/a/package.json', { name: '@example/a', private: true });
  write('packages/a/tsconfig.json', {
    files: ['a.ts'],
    compilerOptions: {
      target: 'ES2023',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      types: [],
      lib: ['ES2023', 'DOM'],
      libReplacement: true,
      strict: true,
      noEmit: true,
      ...options,
    },
  });
  write('packages/a/a.ts', 'export const value = projectLibraryValue;');
  const config = withFixtureGovernanceRoot({
    rootDir: root,
    configPath: file('limina.config.mjs'),
    regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
  });
  return { root, file, write, config };
}

type Fixture = ReturnType<typeof fixture>;
function replacement(
  input: Fixture,
  directory: string,
  value: string,
  library = 'dom',
) {
  const folder = `${directory}/node_modules/@typescript/lib-${library}`;
  input.write(`${folder}/package.json`, {
    name: `@typescript/lib-${library}`,
    version: '1.0.0',
    types: 'index.d.ts',
  });
  input.write(
    `${folder}/index.d.ts`,
    `/// <reference lib="es2020" />\ndeclare const projectLibraryValue: "${value}";`,
  );
  return input.file(`${folder}/index.d.ts`);
}

function program(config: string) {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    config,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {
        throw new Error('Invalid fixture config');
      },
    },
  )!;
  return ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
    projectReferences: parsed.projectReferences,
  });
}

async function build(input: Fixture, manager: LiminaPreflightManager) {
  const result = await runCheckerBuildImpl({
    config: input.config,
    preflight: manager,
    cwd: input.root,
    clearScreen: false,
    report: { defer: true },
  });
  expect(result.passed).toBe(true);
  const graph = await manager.ensureGeneratedGraph();
  const generated = graph.sourceToDts
    .get('tsc')!
    .get(input.file('packages/a/tsconfig.json'))!;
  const compiled = program(generated);
  expect(ts.getPreEmitDiagnostics(compiled)).toEqual([]);
  const { declarationDir, outDir } = compiled.getCompilerOptions();
  const declaration = path.join(declarationDir ?? outDir!, 'a.d.ts');
  return { graph, compiled, declaration: readFileSync(declaration, 'utf8') };
}

it.each(['explicit', 'implicit', 'directive'] as const)(
  'preserves compiler library selection for %s entries in real declaration builds',
  async (entry) => {
    const input = fixture(
      entry === 'implicit'
        ? { lib: undefined }
        : entry === 'directive'
          ? { lib: ['ES2023'] }
          : {},
    );
    const library = entry === 'implicit' ? 'es2023' : 'dom';
    const target = replacement(input, 'packages/a', 'local', library);
    if (entry !== 'explicit') replacement(input, '.', 'workspace', library);
    if (entry === 'directive')
      input.write(
        'packages/a/a.ts',
        '/// <reference lib="dom" />\nexport const value = projectLibraryValue;',
      );
    const source = program(input.file('packages/a/tsconfig.json'));
    expect(ts.getPreEmitDiagnostics(source)).toEqual([]);
    const manager = new LiminaPreflightManager({ config: input.config });
    try {
      const result = await build(input, manager);
      expect(result.declaration).toContain('"local"');
      expect(result.compiled.getCompilerOptions().libReplacement).toBe(true);
      expect(
        result.compiled.isSourceFileDefaultLibrary(
          result.compiled.getSourceFile(target)!,
        ),
      ).toBe(true);
      expect(result.graph.dependencyEdges).toEqual([]);
    } finally {
      manager.dispose();
    }
  },
);

it('retains skipDefaultLibCheck on the original replacement declaration', async () => {
  const input = fixture({ skipDefaultLibCheck: true });
  const target = replacement(input, 'packages/a', 'local');
  input.write(
    path.relative(input.root, target),
    'declare const projectLibraryValue: "local"; declare const invalid: MissingLibraryType;',
  );
  const source = program(input.file('packages/a/tsconfig.json'));
  expect(ts.getPreEmitDiagnostics(source)).toEqual([]);
  const manager = new LiminaPreflightManager({ config: input.config });
  try {
    expect((await build(input, manager)).declaration).toContain('"local"');
  } finally {
    manager.dispose();
  }
});

it('preserves an explicit libReplacement=false without introducing replacement types', async () => {
  const input = fixture({ libReplacement: false });
  replacement(input, 'packages/a', 'local');
  input.write('packages/a/a.ts', 'export const value = document;');
  const manager = new LiminaPreflightManager({ config: input.config });
  try {
    const result = await build(input, manager);
    expect(result.declaration).toContain('Document');
    expect(result.compiled.getCompilerOptions().libReplacement).toBe(false);
  } finally {
    manager.dispose();
  }
});

interface CachedResult {
  restored: boolean;
  libraryPrograms: number;
  generated: string;
  seedRestored?: boolean;
}

it.each([true, undefined])(
  'matches a distinct compiler Program on staged libraries with libReplacement=%s',
  (libraryReplacement) => {
    const input = fixture();
    const target = replacement(input, 'packages/a', 'local');
    replacement(input, '.', 'workspace');
    const configPath = input.file('generated/tsconfig.json');
    const files = new Map([
      [
        input.file('generated/node_modules/@typescript/lib-dom/package.json'),
        JSON.stringify({ types: target }),
      ],
    ]);
    const select = (compiler: typeof ts) => {
      const observer = new AnalysisObserver('graph prepare', performance.now());
      const selections = runWithProfile(observer, () =>
        collectLibrarySelections({
          kind: 'projection',
          compiler,
          configPath,
          libReplacement: libraryReplacement,
          preparationCatalog: true,
          files,
        }),
      );
      const programs = observer
        .snapshot()
        .work.filter(({ op }) => op === 'library-selection-program-create');
      return { selections, programs };
    };
    const catalog = select(ts);
    const fallback = select({ ...ts });
    expect(catalog.selections).toEqual(fallback.selections);
    if (libraryReplacement)
      expect(catalog.selections).toContainEqual({
        fileName: 'lib.dom.d.ts',
        libraryName: '@typescript/lib-dom',
        replacement: true,
        target,
      });
    expect(catalog.programs).toHaveLength(0);
    expect(fallback.programs).toHaveLength(1);
  },
);

it('preserves replacement identity when an output target activates a different default library', async () => {
  const input = fixture({ lib: undefined });
  replacement(input, 'packages/a', 'local', 'es2022');
  replacement(input, '.', 'workspace', 'es2022');
  const sourcePath = input.file('packages/a/tsconfig.json');
  const sourceConfig = JSON.parse(readFileSync(sourcePath, 'utf8'));
  sourceConfig.liminaOptions = {
    outputs: { target: 'ES2022', outDir: 'dist' },
  };
  input.write('packages/a/tsconfig.json', sourceConfig);
  const manager = new LiminaPreflightManager({ config: input.config });
  try {
    await manager.ensureGeneratedArtifactsMaterialized();
    const graph = await manager.ensureGeneratedGraph();
    const output = graph.configToOutputBuild.get('tsc')!.get(sourcePath)!.path;
    await execute(
      process.execPath,
      [
        require.resolve('typescript/bin/tsc'),
        '-b',
        output,
        '--pretty',
        'false',
      ],
      { cwd: input.root },
    );
    expect(
      readFileSync(input.file('packages/a/dist/a.d.ts'), 'utf8'),
    ).toContain('"local"');
    expect(program(output).getCompilerOptions().target).toBe(
      ts.ScriptTarget.ES2022,
    );
    expect(program(sourcePath).getCompilerOptions().target).toBe(
      ts.ScriptTarget.ES2023,
    );
  } finally {
    manager.dispose();
  }
});
async function cached(
  input: Fixture,
  shouldPublishReplacement = false,
): Promise<CachedResult> {
  const url = (name: string) => new URL(`../${name}.ts`, import.meta.url).href;
  input.write(
    'cache-runner.mjs',
    `
import {renameSync} from 'node:fs';
import {AnalysisObserver,runWithProfile} from ${JSON.stringify(url('application/analysis/observability'))};
import {loadConfig} from ${JSON.stringify(url('config/loader'))};
import {LiminaPreflightManager} from ${JSON.stringify(url('preflight/manager'))};
async function collect() {
const events=[];
const observer=new AnalysisObserver('graph prepare',performance.now());
const config=await loadConfig({configPath:${JSON.stringify(input.file('limina.config.mjs'))}});
const manager=new LiminaPreflightManager({config,analysisCache:true,metrics:{record:e=>events.push(e)}});
try {
  await runWithProfile(observer,()=>manager.ensureGeneratedArtifactsMaterialized());
  const graph=await manager.ensureGeneratedGraph();
  await manager.publishAnalysisCache();
  const libraryPrograms = observer.snapshot().work.filter(
    (work) => work.op === 'library-selection-program-create',
  ).length;
  return {
    restored: events.some((event) =>
      event.name === 'analysis-cache' && event.kind === 'restoredContexts' && event.count > 0),
    libraryPrograms,
    generated: graph.sourceToDts.get('tsc').get(${JSON.stringify(input.file('packages/a/tsconfig.json'))}),
  };
}finally{manager.dispose();}
}
if (process.argv[2] === 'publish-replacement') {
  const seed = await collect();
  renameSync(${JSON.stringify(input.file('pending/node_modules'))}, ${JSON.stringify(input.file('packages/a/node_modules'))});
  console.log(JSON.stringify({...await collect(), seedRestored:seed.restored}));
} else {
  console.log(JSON.stringify(await collect()));
}`,
  );
  const result = await execute(
    process.execPath,
    [
      '--import',
      pathToFileURL(require.resolve('tsx')).href,
      input.file('cache-runner.mjs'),
      ...(shouldPublishReplacement ? ['publish-replacement'] : []),
    ],
    { cwd: input.root, env: { ...process.env, TSX_DISABLE_CACHE: '1' } },
  );
  return JSON.parse(result.stdout.trim().split('\n').at(-1)!);
}

it('restores library bindings across processes', async () => {
  const input = fixture();
  const first = replacement(input, '.', 'workspace');
  const cold = await cached(input);
  expect(cold.libraryPrograms).toBe(0);
  expect(program(cold.generated).getSourceFile(first)).toBeDefined();
  const warm = await cached(input);
  expect(warm.restored).toBe(true);
  expect(warm.libraryPrograms).toBe(0);
  expect(program(warm.generated).getSourceFile(first)).toBeDefined();
});

it('invalidates a new higher-priority library replacement across processes', async () => {
  const input = fixture();
  const first = replacement(input, '.', 'workspace');
  expect((await cached(input)).restored).toBe(false);
  const second = replacement(input, 'packages/a', 'local');
  const changed = await cached(input);
  expect(changed.restored).toBe(false);
  const compiled = program(changed.generated);
  expect(compiled.getSourceFile(second)).toBeDefined();
  expect(compiled.getSourceFile(first)).toBeUndefined();
});

it('reuses the library bindings published after a library replacement', async () => {
  const input = fixture();
  const first = replacement(input, '.', 'workspace');
  replacement(input, 'pending', 'local');
  const second = input.file(
    'packages/a/node_modules/@typescript/lib-dom/index.d.ts',
  );
  const changed = await cached(input, true);
  expect(changed.seedRestored).toBe(false);
  expect(changed.restored).toBe(false);
  const restored = await cached(input);
  expect(restored.restored).toBe(true);
  const compiled = program(restored.generated);
  expect(compiled.getSourceFile(second)).toBeDefined();
  expect(compiled.getSourceFile(first)).toBeUndefined();
});

it.each(['success', 'failure'])(
  'bounds concurrent library manifest reads and drains them on %s',
  async (outcome) => {
    const input = fixture({ lib: ['ES5'] });
    for (const library of ['es2015', 'es2020'])
      replacement(input, 'packages/a', 'local', library);
    const manager = new LiminaPreflightManager({ config: input.config });
    const failure = new Error('library manifest read failed');
    const root = input.file('.limina/tsconfig');
    let started = 0;
    let active = 0;
    let peak = 0;
    const read = fs.readFile;
    const spy = vi
      .spyOn(fs, 'readFile')
      .mockImplementation(async (...parameters) => {
        const [file, encoding] = parameters;
        if (
          encoding !== 'utf8' ||
          typeof file !== 'string' ||
          !file.startsWith(root) ||
          !file.includes('/node_modules/@typescript/')
        )
          return read(...parameters);
        const index = started++;
        active++;
        peak = Math.max(peak, active);
        try {
          if (outcome === 'failure' && index === 0) {
            await Promise.resolve();
            throw failure;
          }
          await setImmediate();
          if (outcome === 'failure' && index === 1)
            throw new Error('later library manifest failure');
          return await read(...parameters);
        } finally {
          active--;
        }
      });
    syncBuiltinESMExports();
    try {
      const preparation = manager.ensureGeneratedGraph();
      if (outcome === 'failure') {
        await expect(preparation).rejects.toHaveProperty('cause', failure);
        expect(active).toBe(0);
        expect(started).toBe(peak);
      } else {
        const graph = await preparation;
        const manifests = graph.generatedFiles
          .keys()
          .filter((file) => file.includes('/node_modules/@typescript/'))
          .toArray();
        expect(manifests.length).toBeGreaterThan(16);
        expect(manifests).toHaveLength(started);
      }
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(16);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
      manager.dispose();
    }
  },
);

it('refuses a modified library forwarding manifest before launching the Checker', async () => {
  const input = fixture();
  replacement(input, 'packages/a', 'local');
  const other = replacement(input, '.', 'workspace');
  const manager = new LiminaPreflightManager({ config: input.config });
  try {
    await manager.ensureGeneratedArtifactsMaterialized();
    const graph = await manager.ensureGeneratedGraph();
    const manifest = graph.generatedFiles
      .keys()
      .find((file) =>
        file.endsWith('/node_modules/@typescript/lib-dom/package.json'),
      )!;
    expect(manifest).toBeDefined();
    writeFileSync(manifest, JSON.stringify({ types: other }));
    const result = await runCheckerBuildImpl({
      config: input.config,
      preflight: manager,
      cwd: input.root,
      clearScreen: false,
      report: { defer: true },
    });
    expect(result.passed).toBe(false);
    expect(result.failureKind).toBe('execution-admission');
    expect(result.targetResults).toEqual([]);
  } finally {
    manager.dispose();
  }
});

it('invalidates observed source lookups when a missing replacement appears in an existing scope', () => {
  const input = fixture();
  input.write('node_modules/@typescript/other/index.d.ts', 'export {};');
  const epoch = new EpochInputs();
  const select = () =>
    collectLibrarySelections({
      compiler: ts,
      configPath: input.file('packages/a/tsconfig.json'),
      kind: 'source',
      libReplacement: true,
      preparationCatalog: true,
    });
  const before = epoch.run(select);
  const saved = epoch.snapshot()!;
  expect(before.some((entry) => entry.replacement)).toBe(false);
  expect(new EpochInputs().validateSynchronous(saved)).toBe(true);

  const candidate = 'node_modules/@typescript/lib-dom.d.ts';
  input.write(candidate, 'declare const late: true;');
  expect(new EpochInputs().validateSynchronous(saved)).toBe(false);
  expect(select()).toContainEqual({
    fileName: 'lib.dom.d.ts',
    libraryName: '@typescript/lib-dom',
    target: input.file(candidate),
    replacement: true,
  });
});

it.each(['inactive', 'source', 'generated'] as const)(
  'rechecks %s library candidates before execution without a library Program',
  async (location) => {
    const input = fixture({ libReplacement: location !== 'inactive' });
    input.write(
      'packages/a/node_modules/@types/other/index.d.ts',
      'export {};',
    );
    const manager = new LiminaPreflightManager({ config: input.config });
    try {
      await manager.ensureGeneratedArtifactsMaterialized();
      const graph = await manager.ensureGeneratedGraph();
      const generatedConfigs = new Set(
        (graph.libraryProjections ?? []).map(
          (receipt) => receipt.generatedConfig,
        ),
      );
      expect(generatedConfigs.size).toBeGreaterThan(0);
      const observer = new AnalysisObserver(
        'execution-library-check',
        performance.now(),
      );
      runWithProfile(observer, () => {
        assertExecutionLibraryProjections(graph, generatedConfigs);
      });
      const programs = observer
        .snapshot()
        .work.filter(({ op }) => op === 'library-selection-program-create');
      expect(programs).toHaveLength(0);

      const generated = graph.sourceToDts
        .get('tsc')!
        .get(input.file('packages/a/tsconfig.json'))!;
      const candidate =
        location === 'generated'
          ? path.relative(
              input.root,
              path.join(
                path.dirname(generated),
                'node_modules/@typescript/lib-dom.ts',
              ),
            )
          : 'packages/a/node_modules/@types/typescript__lib-dom.d.ts';
      input.write(candidate, 'declare const late: true;');
      const recheck = () =>
        assertExecutionLibraryProjections(graph, generatedConfigs);
      if (location === 'inactive') expect(recheck).not.toThrow();
      else expect(recheck).toThrow(/Compiler library selections changed/);
    } finally {
      manager.dispose();
    }
  },
);
