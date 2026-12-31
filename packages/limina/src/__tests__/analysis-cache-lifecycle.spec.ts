import type { AnalysisRead } from '#utils/analysis-input';
import { observeAnalysisRead, readAnalysisInput } from '#utils/analysis-input';
import { resolveExistingFilePath } from '#utils/module-resolution';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { glob } from 'tinyglobby';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { parseProjectConfigWithExtensions } from '../checker/project-base';
import { loadConfig } from '../config/loader';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import {
  currentEvidenceSpool,
  withProjectEvidence,
} from '../core/analysis-cache/evidence-scope';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { parseAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import type { GeneratedTsconfigGraphResult } from '../core/build-graph/types';
import { readJsonFile } from '../core/workspace/package-manifest';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { runExecutionTasks } from '../execution/executor';
import type { ExecutionTask } from '../execution/tasks';
import { taskId } from '../execution/tasks';
import { LiminaPreflightManager } from '../preflight';
import { AnalysisCacheController } from '../preflight/analysis-cache';
import { AnalysisCacheStore } from '../preflight/analysis-cache-store';
import { createPreflightGenerationController } from '../preflight/generation';
import { readStoredAnalysisSnapshot } from './helpers/analysis-snapshot';
import { createEmptyFixtureArtifactPlan } from './helpers/artifact-plan';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function createFixture(initialFiles: Record<string, string | Buffer> = {}) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-cache-lifecycle-'));
  const rootDirectory = realpathSync(temporary);
  roots.push(rootDirectory);
  const file = createFixturePathResolver(rootDirectory);
  const write = (relativePath: string, content: string | Buffer) => {
    const target = file(relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  write('package.json', '{"name":"fixture","private":true}');
  write('limina.config.mjs', 'export default {};');
  for (const [relativePath, content] of Object.entries(initialFiles))
    write(relativePath, content);
  const config = withFixtureGovernanceRoot({
    rootDir: rootDirectory,
    configPath: file('limina.config.mjs'),
  });
  const namespace = createLiminaArtifactNamespace({
    rootDir: rootDirectory,
    generation: 0,
  });
  const store = (identity = 'fixture') =>
    new AnalysisCacheStore({
      namespace,
      identity,
      configPath: config.configPath,
      configVersion: 'fixture-config',
    });
  const cache = (identity = 'fixture') =>
    new NativeAnalysisCache(identity, undefined, 'fixture-config');
  const seedStore = async (identity = 'fixture') => {
    const seeded = store(identity);
    seeded.read();
    await seeded.publish(cache(identity));
    return seeded;
  };
  const observer = () => {
    const profile = new AnalysisObserver('cache test', performance.now());
    profile.setRoot(rootDirectory);
    return profile;
  };
  return {
    path: file,
    rootDir: rootDirectory,
    config,
    namespace,
    write,
    store,
    cache,
    seedStore,
    observer,
    controller: (overrideConfig = config) =>
      new AnalysisCacheController(overrideConfig, namespace),
    indexFiles: () =>
      glob('.limina/cache/**/index.liminainfo', { cwd: rootDirectory }),
  };
}

function observeFile(filePath: string): string {
  return readAnalysisInput(filePath, () => readFileSync(filePath, 'utf8'));
}

function analyzeController<Result>(
  controller: AnalysisCacheController,
  analyze: () => Promise<Result>,
  refresh: () => void = () => controller.refresh(),
): Promise<Result> {
  return controller.analyze({ refresh, analyze });
}

function storedSnapshot(store: AnalysisCacheStore) {
  return parseAnalysisSnapshot(
    readStoredAnalysisSnapshot(store.path),
    store.identity,
  );
}

async function withPreflightManager<Result>(
  manager: LiminaPreflightManager,
  run: (manager: LiminaPreflightManager) => Promise<Result>,
): Promise<Result> {
  try {
    return await run(manager);
  } finally {
    manager.dispose();
  }
}

describe('glob discovery freshness', () => {
  function input(
    workspace: ReturnType<typeof createFixture>,
    value: string[],
    kind: 'glob' | 'ts-directory' = 'glob',
  ): AnalysisRead {
    return {
      path: workspace.rootDir,
      key: 'workspace-glob',
      descriptor:
        kind === 'glob'
          ? {
              kind: 'glob',
              patterns: ['packages/*'],
              options: {
                absolute: true,
                cwd: workspace.rootDir,
                onlyDirectories: true,
                ignore: [],
              },
            }
          : {
              kind: 'ts-directory',
              arguments: [workspace.rootDir, null, null, null, null],
            },
      value,
      read: () => value,
    };
  }

  it('accepts reordered glob results during observation and final validation without mutating the reader', async () => {
    const workspace = createFixture();
    const first = [workspace.path('packages/b'), workspace.path('packages/a')];
    const next = first.toReversed();
    const epoch = new EpochInputs();
    epoch.run(() =>
      observeAnalysisRead({ ...input(workspace, first), read: () => next }),
    );
    await expect(epoch.assertStable()).resolves.toBeUndefined();
    expect(() =>
      epoch.run(() => observeAnalysisRead(input(workspace, next))),
    ).not.toThrow();
    expect(first).toEqual([
      workspace.path('packages/b'),
      workspace.path('packages/a'),
    ]);
  });

  it('replays unordered persisted glob membership and still rejects added directories', async () => {
    const workspace = createFixture();
    mkdirSync(workspace.path('packages/a'), { recursive: true });
    mkdirSync(workspace.path('packages/b'), { recursive: true });
    const epoch = new EpochInputs();
    const current = await glob('packages/*', {
      absolute: true,
      cwd: workspace.rootDir,
      onlyDirectories: true,
      ignore: [],
    });
    epoch.run(() =>
      observeAnalysisRead(input(workspace, current.toReversed())),
    );
    const saved = epoch.snapshot()!;
    await expect(new EpochInputs().validate(saved)).resolves.toBe(true);
    mkdirSync(workspace.path('packages/c'), { recursive: true });
    await expect(new EpochInputs().validate(saved)).resolves.toBe(false);
  });

  it('retains ordered non-glob observations and rejects removed glob members', async () => {
    const workspace = createFixture();
    const first = [workspace.path('a.ts'), workspace.path('b.ts')];
    for (const [kind, read] of [
      ['ts-directory', () => first.toReversed()],
      ['glob', () => first.slice(0, 1)],
    ] as const) {
      const epoch = new EpochInputs();
      epoch.run(() =>
        observeAnalysisRead({ ...input(workspace, first, kind), read }),
      );
      await expect(epoch.assertStable()).rejects.toThrow(
        'Analysis input changed during analysis',
      );
    }
  });
});

describe('replayed input freshness', () => {
  it.each(['synchronous', 'asynchronous'] as const)(
    'retains %s replay observations and rejects changes and conflicting live inputs',
    async (mode) => {
      const workspace = createFixture({
        'input.ts': 'export const value = 1;',
      });
      const file = workspace.path('input.ts');
      const original = new EpochInputs();
      const observe = (epoch: EpochInputs) =>
        epoch.run(() => observeFile(file));
      observe(original);
      const saved = original.snapshot()!;
      const canReplay = async (epoch: EpochInputs) =>
        mode === 'synchronous'
          ? epoch.validateSynchronous(saved)
          : epoch.validate(saved);
      const restored = new EpochInputs();
      expect(await canReplay(restored)).toBe(true);
      workspace.write('input.ts', 'export const value = 2;');
      await expect(restored.assertStable()).rejects.toThrow(
        'Analysis input changed during analysis',
      );
      expect(await canReplay(new EpochInputs())).toBe(false);
      const conflicting = new EpochInputs();
      observe(conflicting);
      workspace.write('input.ts', 'export const value = 1;');
      await expect(canReplay(conflicting)).rejects.toThrow(
        'Analysis input changed during analysis',
      );
    },
  );
});

describe('analysis transaction and publication', () => {
  it.each<{
    analysisCache: boolean | 'read-only';
    inputKind: string;
    cache: boolean | undefined;
    force: boolean;
  }>([
    ...([true, false, 'read-only'] as const).flatMap((analysisCache) =>
      ['module', 'declared', 'governance'].map((inputKind) => ({
        analysisCache,
        inputKind,
        cache: undefined,
        force: false,
      })),
    ),
    ...([true, 'read-only'] as const).flatMap((analysisCache) =>
      ['module', 'governance'].map((inputKind) => ({
        analysisCache,
        inputKind,
        cache: false,
        force: true,
      })),
    ),
  ])(
    'rejects $inputKind drift with caller $analysisCache, cache $cache and force $force',
    async ({ analysisCache, inputKind, cache, force }) => {
      const workspace = createFixture({
        'policy.mjs': 'export default {pipelines: { first: [] }};',
        'limina.config.mjs': `import config from './policy.mjs'; export default {...config,${
          inputKind === 'declared'
            ? "cache:{dependencies:['./rules.json']}"
            : `cache:${String(cache)}`
        }};`,
        'rules.json': '{}',
      });
      const [driftFile, driftContent] = {
        module: ['policy.mjs', 'export default {pipelines: { second: [] }};'],
        declared: ['rules.json', 'export default {pipelines: { second: [] }};'],
        governance: ['package.json', '{"name":"changed","private":true}'],
      }[inputKind as 'module' | 'declared' | 'governance'];
      const driftPath = workspace.path(driftFile);
      const loader = new URL('../config/loader.ts', import.meta.url).href;
      const preflight = new URL('../preflight/manager.ts', import.meta.url)
        .href;
      workspace.write(
        'runner.mjs',
        `
import {loadConfig} from ${JSON.stringify(loader)};
import {LiminaPreflightManager} from ${JSON.stringify(preflight)};
import {writeFileSync} from 'node:fs';
const config = await loadConfig(${JSON.stringify({ configPath: workspace.config.configPath, cwd: workspace.rootDir })});
const manager = new LiminaPreflightManager({config, analysisCache: ${JSON.stringify(analysisCache)}, forceAnalysisCache:${force}});
try {
  await manager.ensureGeneratedGraph();
  writeFileSync(${JSON.stringify(driftPath)}, ${JSON.stringify(driftContent)});
  let error;
  try { await manager.publishAnalysisCache(); } catch (caught) { error = caught.message; }
  console.log(JSON.stringify({error, pipelines: config.pipelines}));
} finally { manager.dispose(); }
`,
      );
      const output = execFileSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href,
          workspace.path('runner.mjs'),
        ],
        { encoding: 'utf8' },
      );
      expect(JSON.parse(output.trim())).toEqual({
        error: expect.stringContaining('Run the command again'),
        pipelines: { first: [] },
      });
    },
  );

  function parseAndObserveStrict(
    workspace: ReturnType<typeof createFixture>,
    controller: AnalysisCacheController,
  ) {
    const parsed = parseProjectConfigWithExtensions(
      {
        configPath: workspace.path('tsconfig.json'),
        projectRootDir: workspace.rootDir,
      },
      [],
    );
    controller.cache.inputs.observeConfig(parsed.configClosure);
    return parsed.options.strict;
  }

  it('accepts the decoded TypeScript closure through UTF-8 and UTF-16 BOMs', async () => {
    const workspace = createFixture({
      'a.ts': 'export {};',
      'tsconfig.json': '\u{FEFF}{"extends":"./middle.json"}',
      'middle.json': Buffer.from(
        '\u{FEFF}{"extends":"./base.json"}',
        'utf16le',
      ),
      'base.json': Buffer.from(
        '\u{FEFF}{"compilerOptions":{"strict":true}}',
        'utf16le',
      ).swap16(),
    });
    const controller = workspace.controller();
    const result = await analyzeController(controller, async () =>
      parseAndObserveStrict(workspace, controller),
    );
    expect(result).toBe(true);
    await controller.publish();
  });

  it('reparses effective configuration after drift and discards the old epoch', async () => {
    const workspace = createFixture({
      'tsconfig.json': '{"compilerOptions":{"strict":false}}',
      'a.ts': 'export {};',
    });
    const controller = workspace.controller();
    let attempts = 0;
    const result = await analyzeController(controller, async () => {
      attempts += 1;
      const strict = parseAndObserveStrict(workspace, controller);
      if (attempts === 1)
        workspace.write('tsconfig.json', '{"compilerOptions":{"strict":true}}');
      return strict;
    });
    expect(result).toBe(true);
    expect(attempts).toBe(2);
    await controller.publish();
  });

  it('stops on Limina configuration drift and a new invocation loads the new binding', async () => {
    const workspace = createFixture();
    const controller = workspace.controller();
    let retries = 0;
    await expect(
      analyzeController(
        controller,
        async () => {
          workspace.write(
            'limina.config.mjs',
            'export default {pipelines:{changed:[]}};',
          );
        },
        () => {
          retries += 1;
          controller.refresh();
        },
      ),
    ).rejects.toThrow('Run the command again');
    expect(retries).toBe(0);
    const config = await loadConfig({
      configPath: workspace.config.configPath,
      cwd: workspace.rootDir,
    });
    expect(config.pipelines).toHaveProperty('changed');
    const next = workspace.controller(config);
    await expect(
      analyzeController(next, async () => config.pipelines),
    ).resolves.toHaveProperty('changed');
  });

  it('bounds repeated drift and rejects a result from a replaced epoch', async () => {
    const workspace = createFixture({ input: '0' });
    const controller = workspace.controller();
    let attempts = 0;
    await expect(
      analyzeController(controller, async () => {
        observeFile(workspace.path('input'));
        workspace.write('input', String(++attempts));
      }),
    ).rejects.toThrow('Analysis input changed');
    expect(attempts).toBe(2);
    const waiting = Promise.withResolvers<void>();
    const late = analyzeController(controller, () => waiting.promise);
    controller.refresh();
    waiting.resolve();
    await expect(late).rejects.toThrow('epoch was replaced');
  });

  it('preserves a newer snapshot revision and treats corrupted JSON as a miss', async () => {
    const workspace = createFixture();
    const first = workspace.store();
    const stale = workspace.store();
    expect(first.read()).toBeUndefined();
    expect(stale.read()).toBeUndefined();
    await first.publish(workspace.cache());
    const published = readFileSync(first.path, 'utf8');
    await stale.publish(workspace.cache());
    expect(readFileSync(first.path, 'utf8')).toBe(published);
    writeFileSync(first.path, '{broken');
    expect(first.read()).toBeUndefined();
    await first.publish(workspace.cache());
    expect(storedSnapshot(first)).toBeDefined();
    expect(first.read()).toBeUndefined();
  });

  it('refreshes a snapshot after reading its physical baseline without restoring the model', async () => {
    const workspace = createFixture();
    const store = await workspace.seedStore();
    const previous = readFileSync(store.path);
    const refreshing = workspace.store();
    expect(refreshing.read({ restore: false })).toBeUndefined();
    expect(readFileSync(store.path)).toEqual(previous);
    await refreshing.publish(workspace.cache());
    expect(readFileSync(store.path)).not.toEqual(previous);
    expect(storedSnapshot(refreshing)).toBeDefined();
  });

  it('does not publish after an observed runtime or discovery input changes', async () => {
    const workspace = createFixture({ 'resources/style.css': 'old' });
    const controller = workspace.controller();
    await analyzeController(controller, async () => {
      observeFile(workspace.path('resources', 'style.css'));
    });
    workspace.write('resources/style.css', 'new');
    await expect(controller.publish()).rejects.toThrow(
      'Analysis input changed',
    );
  });
});

it('does not replay a completed command or execution task when graph analysis retries', async () => {
  const workspace = createFixture({ 'a.ts': 'before' });
  let analyses = 0;
  let taskRuns = 0;
  const preflight: LiminaPreflightManager = new LiminaPreflightManager({
    config: workspace.config,
    analysisCache: true,
    generatedGraphProvider: async () => {
      analyses += 1;
      observeFile(workspace.path('a.ts'));
      if (analyses === 1) workspace.write('a.ts', 'after');
      return {
        changed: false,
        artifactPlan: createEmptyFixtureArtifactPlan(
          preflight.artifactNamespace,
        ),
      } as GeneratedTsconfigGraphResult;
    },
  });
  const command: ExecutionTask = {
    id: taskId('count'),
    label: 'count',
    kind: 'command',
    issueTask: 'command',
    generation: 0,
    order: 0,
    failPolicy: 'stop-pipeline',
    invalidatesPreflight: true,
    resources: {},
    run: async () => {
      execFileSync(process.execPath, [
        '-e',
        'require("node:fs").appendFileSync(process.argv[1], "run\\n")',
        workspace.path('count'),
      ]);
      return { status: 'passed', issues: [] };
    },
  };
  const analyze: ExecutionTask = {
    id: taskId('graph'),
    label: 'graph',
    kind: 'task',
    issueTask: 'graph:check',
    generation: 1,
    order: 1,
    after: [command.id],
    failPolicy: 'continue',
    resources: {},
    run: async () => {
      taskRuns += 1;
      await preflight.ensureGeneratedGraph();
      return { status: 'passed', issues: [] };
    },
  };
  await withPreflightManager(preflight, async () => {
    const result = await runExecutionTasks({
      command: 'limina check fixture',
      rootDir: workspace.rootDir,
      preflight,
      tasks: [command, analyze],
    });
    expect(result.passed).toBe(true);
    expect(analyses).toBe(2);
    expect(taskRuns).toBe(1);
    expect(readFileSync(workspace.path('count'), 'utf8')).toBe('run\n');
  });
});

it('validates changed publication once per write boundary', async () => {
  const workspace = createFixture({
    'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}',
    input: 'stable',
  });
  const input = workspace.path('input');
  const controller = workspace.controller();
  let reads = 0;
  await analyzeController(controller, async () => {
    readAnalysisInput(input, () => {
      reads += 1;
      return readFileSync(input, 'utf8');
    });
  });
  reads = 0;
  await controller.publish();
  expect(reads).toBe(2);
  workspace.write('input', 'drift');
  await expect(controller.publish()).rejects.toThrow('Analysis input changed');
  workspace.write('input', 'stable');
});

it('does not mark a new epoch analyzed when input revalidation overlaps refresh', async () => {
  const workspace = createFixture({ input: 'stable' });
  const input = workspace.path('input');
  const controller = workspace.controller();
  let isRevalidating = false;
  await expect(
    analyzeController(controller, async () => {
      readAnalysisInput(input, () => {
        if (isRevalidating) queueMicrotask(() => controller.refresh());
        return readFileSync(input, 'utf8');
      });
      isRevalidating = true;
    }),
  ).rejects.toThrow('Analysis epoch was replaced');
  await controller.publish();
  expect(await workspace.indexFiles()).toEqual([]);
});

it.each([
  ['reusable', 'advance'],
  ['reusable', 'dispose'],
  ['cli', 'advance'],
  ['cli', 'dispose'],
] as const)(
  'rejects a pending index publication across %s manager %s',
  async (owner, action) => {
    const workspace = createFixture({
      'tsconfig.json':
        '{"include":["*.ts"],"compilerOptions":{"types":[],"noLib":true}}',
      'entry.ts': 'export {};',
    });
    const options = { analysisCache: true, config: workspace.config };
    const manager =
      owner === 'cli'
        ? LiminaPreflightManager.forCliCheck(options)
        : new LiminaPreflightManager(options);
    await withPreflightManager(manager, async () => {
      await manager.ensureGeneratedGraph();
      const pending = manager.publishAnalysisCache();
      if (action === 'dispose') manager.dispose();
      else {
        createPreflightGenerationController(manager).startNextGeneration();
        workspace.write('added.ts', 'export {};');
      }
      await expect(pending).rejects.toThrow(
        action === 'dispose' ? 'disposed' : 'Analysis epoch was replaced',
      );
      expect(await workspace.indexFiles()).toEqual([]);
    });
  },
);

it('preserves the previous index when its writer loses ownership during final validation', async () => {
  const workspace = createFixture();
  const store = await workspace.seedStore();
  const previous = readFileSync(store.path);
  const next = workspace.cache();
  workspace.write('input', 'new');
  next.inputs.observe(workspace.path('input'), 'content');
  const owner = new AbortController();
  let validations = 0;
  await expect(
    store.publish(
      next,
      () => {
        if (++validations === 2)
          queueMicrotask(() => owner.abort(new Error('Writer retired')));
      },
      () => owner.signal.throwIfAborted(),
    ),
  ).rejects.toThrow('Writer retired');
  expect(readFileSync(store.path)).toEqual(previous);
});

it('rejects drift after temporary snapshot serialization and before atomic replacement', async () => {
  const workspace = createFixture({ input: 'first' });
  const store = workspace.store();
  const cache = workspace.cache();
  cache.inputs.observe(workspace.path('input'), 'content');
  let validations = 0;
  await expect(
    store.publish(cache, () => {
      validations += 1;
      if (validations === 2) throw new Error('late configuration drift');
    }),
  ).rejects.toThrow('late configuration drift');
  expect(validations).toBe(2);
  expect(store.read()).toBeUndefined();
});

it('distinguishes content and existence observations of the same manifest', async () => {
  const workspace = createFixture();
  const controller = workspace.controller();
  let retries = 0;
  const result = await analyzeController(
    controller,
    async () => ({
      manifest: readJsonFile(workspace.path('package.json')),
      target: resolveExistingFilePath(workspace.path('package.json')),
    }),
    () => {
      retries += 1;
      controller.refresh();
    },
  );
  expect(result).toEqual({
    manifest: { name: 'fixture', private: true },
    target: workspace.path('package.json'),
  });
  expect(retries).toBe(0);
  await controller.publish();
});

it('rejects governance changes during config evaluation and the creation of a nearer root', async () => {
  const workspace = createFixture({
    'limina.config.mjs': `import {writeFileSync} from 'node:fs';
writeFileSync(new URL('./package.json',import.meta.url),'${JSON.stringify({ name: 'changed', private: true })}');
export default {};`,
  });
  await expect(
    loadConfig({
      configPath: workspace.config.configPath,
      cwd: workspace.rootDir,
    }),
  ).rejects.toThrow('Run the command again');
  workspace.write('nested/limina.config.mjs', 'export default {};');
  const nested = await loadConfig({
    configPath: workspace.path('nested/limina.config.mjs'),
    cwd: workspace.rootDir,
  });
  const controller = workspace.controller(nested);
  workspace.write('nested/package.json', '{"name":"nearer","private":true}');
  await expect(analyzeController(controller, async () => {})).rejects.toThrow(
    'Run the command again',
  );
});

it.each([
  'previous-schema',
  'legacy-layout',
  'incompatible',
  'corrupt',
  'forced',
] as const)(
  'keeps a physical CAS baseline for %s snapshots',
  async (baseline) => {
    const workspace = createFixture();
    const seed = await workspace.seedStore('old-tools');
    if (baseline === 'corrupt') writeFileSync(seed.path, '{broken');
    else if (baseline === 'previous-schema' || baseline === 'legacy-layout') {
      const obsolete = JSON.parse(readFileSync(seed.path, 'utf8'));
      if (baseline === 'previous-schema') {
        obsolete.header.schema -= 1;
      } else {
        obsolete.header.schema = 15;
        obsolete.header.implementation = 'config-ownership-v33';
        obsolete.storage.version = 3;
      }
      writeFileSync(seed.path, JSON.stringify(obsolete));
    }
    const staleIdentity =
      baseline === 'incompatible' ? 'new-tools' : 'old-tools';
    const stale = workspace.store(staleIdentity);
    const profile = workspace.observer();
    runWithProfile(profile, () => {
      expect(stale.read({ restore: baseline !== 'forced' })).toBeUndefined();
    });
    await workspace.seedStore('other-tools');
    const published = readFileSync(seed.path, 'utf8');
    await runWithProfile(profile, () =>
      stale.publish(workspace.cache(staleIdentity)),
    );
    expect(readFileSync(seed.path, 'utf8')).toBe(published);
    expect(profile.snapshot().decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          layer: 'analysis-snapshot',
          stage: 'lookup',
          outcome: 'found',
        }),
        expect.objectContaining({
          layer: 'analysis-snapshot',
          stage: 'admission',
          outcome: baseline === 'forced' ? 'bypassed' : 'rejected',
          causes: [
            {
              code: {
                forced: 'force-skip-restore',
                'previous-schema': 'incompatible-header',
                'legacy-layout': 'incompatible-header',
                incompatible: 'identity-mismatch',
                corrupt: 'invalid-index-json',
              }[baseline],
            },
          ],
        }),
        expect.objectContaining({
          layer: 'analysis-snapshot',
          stage: 'publication',
          outcome: 'not-published',
          causes: [{ code: 'writer-superseded' }],
        }),
      ]),
    );
  },
);

it('propagates a late observation failure even when it has a filesystem error code', async () => {
  const workspace = createFixture();
  const store = workspace.store();
  store.read();
  let checks = 0;
  await expect(
    store.publish(workspace.cache(), () => {
      checks += 1;
      if (checks === 2)
        throw Object.assign(new Error('observed module became unreadable'), {
          code: 'EACCES',
        });
    }),
  ).rejects.toThrow('observed module became unreadable');
  expect(checks).toBe(2);
  expect(store.read()).toBeUndefined();
});

it('retains the publication outcome when releasing the lease fails after index replacement', async () => {
  const workspace = createFixture();
  const store = workspace.store();
  const profile = workspace.observer();
  store.read();
  let checks = 0;
  const lease = path.join(
    workspace.namespace.canonicalRootDir,
    '.state',
    'leases',
  );
  await expect(
    runWithProfile(profile, () =>
      store.publish(workspace.cache(), async () => {
        if (++checks !== 2) return;
        const [entry] = await glob('analysis-*/writer/owner-*.json', {
          cwd: lease,
        });
        expect(entry).toBeDefined();
        rmSync(path.join(lease, entry!));
      }),
    ),
  ).rejects.toThrow(/lease ownership changed before release/);
  const report = profile.snapshot();
  const decisions = report.decisions.filter(
    ({ stage }) => stage === 'publication',
  );
  expect(decisions).toMatchObject([
    { layer: 'analysis-snapshot', outcome: 'published' },
  ]);
  expect(report.work).toContainEqual(
    expect.objectContaining({
      op: 'snapshot.lease-release',
      end: 'failed',
      reason: 'lease-release-failed',
    }),
  );
  expect(storedSnapshot(store)).toBeDefined();
});

it('does not equate physically different corrupt snapshot bytes after UTF-8 replacement', async () => {
  const workspace = createFixture();
  const store = await workspace.seedStore();
  const before = Buffer.from([0xff]);
  const after = Buffer.from([0xfe]);
  expect(before.toString('utf8')).toBe(after.toString('utf8'));
  writeFileSync(store.path, before);
  expect(store.read()).toBeUndefined();
  writeFileSync(store.path, after);
  await store.publish(workspace.cache());
  expect(readFileSync(store.path)).toEqual(after);
});

it('rejects incompatible root metadata before reading ordinary model fields', () => {
  const snapshot = new NativeAnalysisCache(
    'fixture',
    undefined,
    'second',
  ).snapshot();
  expect(parseAnalysisSnapshot(snapshot, 'fixture', 'second')).toBeDefined();
  const guarded = (root: Record<string, unknown>, message: string) =>
    Object.defineProperty(root, 'inputs', {
      get: () => {
        throw new Error(message);
      },
    });
  expect(
    parseAnalysisSnapshot(
      guarded(
        { header: snapshot.header },
        'Old scope records must not be consumed.',
      ),
      'fixture',
      'different',
    ),
  ).toBeUndefined();
  for (const configModules of [
    undefined,
    {
      ...snapshot.configModules,
      complete: false,
      otherUnknownReasons: ['custom-loader-unobserved'],
    },
    {
      ...snapshot.configModules,
      complete: true,
      otherUnknownReasons: ['custom-loader-unobserved'],
    },
  ])
    expect(
      parseAnalysisSnapshot(
        guarded(
          { header: snapshot.header, configModules },
          'Incomplete config must reject before adopting ordinary inputs.',
        ),
        'fixture',
        'second',
      ),
    ).toBeUndefined();
});

it.skipIf(
  process.env.LIMINA_WORKFLOW === 'legacy' ||
    process.env.LIMINA_WORKFLOW === 'shadow',
)(
  'retires uncached evidence at the last read of each command generation',
  () => {
    const workspace = createFixture();
    const manager = new LiminaPreflightManager({
      config: { ...workspace.config, cache: false },
      analysisCache: true,
    });
    const controller = createPreflightGenerationController(manager);
    const capture = () =>
      withProjectEvidence(manager.providers.projectDependencies, () =>
        currentEvidenceSpool()!.write(Buffer.from('same page')),
      );
    const release = manager.retainActiveProviders();
    try {
      const old = capture();
      controller.startNextGeneration();
      const current = capture();
      expect(old.read().toString()).toBe('same page');
      release();
      expect(() => old.read()).toThrow(/closed/);
      expect(current.read().toString()).toBe('same page');
      controller.startNextGeneration();
      expect(() => current.read()).toThrow(/closed/);
    } finally {
      release();
      manager.dispose();
    }
  },
);

it('reuses an unanalyzed snapshot baseline across refresh when unchanged and reloads when replaced on disk', async () => {
  const workspace = createFixture({
    'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}',
    input: 'initial',
  });
  const store = await workspace.seedStore();
  expect(store.canReuseUnanalyzedBaseline()).toBe(true);
  const observer = workspace.store();
  expect(observer.canReuseUnanalyzedBaseline()).toBe(false);
  expect(observer.read({ restore: false })).toBeUndefined();
  expect(observer.canReuseUnanalyzedBaseline()).toBe(true);
  writeFileSync(observer.path, '{replaced');
  expect(observer.canReuseUnanalyzedBaseline()).toBe(false);
  rmSync(observer.path, { force: true });

  const loader = new URL('../config/loader.ts', import.meta.url).href;
  const cacheModule = new URL('../preflight/analysis-cache.ts', import.meta.url)
    .href;
  const namespaceModule = new URL(
    '../domain/artifacts/namespace.ts',
    import.meta.url,
  ).href;
  workspace.write(
    'runner.mjs',
    `
import { writeFileSync } from 'node:fs';
import { loadConfig } from ${JSON.stringify(loader)};
import { AnalysisCacheController } from ${JSON.stringify(cacheModule)};
import { createLiminaArtifactNamespace } from ${JSON.stringify(namespaceModule)};
const rootDir = ${JSON.stringify(workspace.rootDir)};
const inputPath = ${JSON.stringify(workspace.path('input'))};
const config = await loadConfig({ configPath: ${JSON.stringify(workspace.config.configPath)}, cwd: rootDir });
const namespace = createLiminaArtifactNamespace({ rootDir, generation: 0 });
const seed = new AnalysisCacheController(config, namespace);
await seed.analyze({
  refresh: () => seed.refresh(),
  analyze: async () => { seed.cache.inputs.observe(inputPath, 'content'); },
});
await seed.publish();

const controller = new AnalysisCacheController(config, namespace);
const initialPrevious = controller.cache.previous;
controller.refresh();
const reusedSameInstance = controller.cache.previous === initialPrevious;

writeFileSync(inputPath, 'updated');
const next = new AnalysisCacheController(config, namespace);
await next.analyze({
  refresh: () => next.refresh(),
  analyze: async () => { next.cache.inputs.observe(inputPath, 'content'); },
});
await next.publish();

controller.refresh();
const reloadedAfterChange =
  controller.cache.previous !== undefined &&
  controller.cache.previous !== initialPrevious &&
  controller.cache.previous.header.revision !== initialPrevious?.header.revision;
console.log(JSON.stringify({
  hasInitial: initialPrevious !== undefined,
  reusedSameInstance,
  reloadedAfterChange,
}));
`,
  );
  const output = execFileSync(
    process.execPath,
    [
      '--import',
      pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href,
      workspace.path('runner.mjs'),
    ],
    { encoding: 'utf8' },
  );
  expect(JSON.parse(output.trim())).toEqual({
    hasInitial: true,
    reusedSameInstance: true,
    reloadedAfterChange: true,
  });
});
