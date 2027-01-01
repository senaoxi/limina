import { execFile } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ClientGovernanceCollector,
  DaemonGovernanceCollector,
  runWithDaemonGovernanceCollector,
} from '../application/analysis/daemon-governance-profile';
import {
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { effectiveConfigVersion } from '../config/analysis-version';
import { receiveConfig } from '../config/transfer';
import { ProjectBatch } from '../core/analysis-cache/project-batch';
import { nativeCompilerPathPolicy } from '../core/typescript-semantic/compiler-path-key';
import {
  collectValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import { DaemonComputeService } from '../daemon/compute-service';
import { endpoint } from '../daemon/endpoint';
import { captureStamps } from '../daemon/governance-data';
import {
  publicationChunk,
  publicationForTransfer,
  publicationReader,
} from '../daemon/publication-blocks';
import { DaemonRuntimeMonitor } from '../daemon/runtime-monitor';
import { WorkspaceSession } from '../daemon/session';
import * as watcherBackend from '../daemon/watcher-backend';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { AnalysisCacheController } from '../preflight/analysis-cache';
import {
  AnalysisCacheStore,
  publishDetachedAnalysisCache,
} from '../preflight/analysis-cache-store';
import * as materialization from '../preflight/materialization';
import {
  coverageRule,
  graphRule,
  graphSuccess,
} from './helpers/daemon-governance';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

const roots: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.LIMINA_DAEMON_PREWARM;
  delete process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS;
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeProjectChain(
  file: ReturnType<typeof createFixturePathResolver>,
): void {
  writeFileSync(
    file('package.json'),
    JSON.stringify({
      name: 'impact-workspace',
      private: true,
      type: 'module',
      workspaces: ['packages/*'],
      packageManager: 'npm@11.6.1',
    }),
  );
  mkdirSync(file('node_modules', '@impact'));
  for (const [name, next] of [
    ['a', 'b'],
    ['b', 'c'],
    ['c', undefined],
  ] as const) {
    mkdirSync(file('packages', name, 'src'), { recursive: true });
    writeFileSync(
      file('packages', name, 'package.json'),
      JSON.stringify({
        name: `@impact/${name}`,
        private: true,
        type: 'module',
        exports: { '.': './src/index.ts' },
        dependencies: next ? { [`@impact/${next}`]: '*' } : {},
      }),
    );
    symlinkSync(
      file('packages', name),
      file('node_modules', '@impact', name),
      'junction',
    );
    writeFileSync(
      file('packages', name, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          types: [],
          lib: ['es5'],
          module: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      }),
    );
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      next
        ? `export { value } from '@impact/${next}';\n`
        : "export { value } from './local.js';\n",
    );
    if (!next) {
      for (const fileName of ['local.ts', 'provider.ts'])
        writeFileSync(
          file('packages', name, 'src', fileName),
          'export const value: number = 1;\n',
        );
    }
  }
}

function writeSingleProject(
  file: ReturnType<typeof createFixturePathResolver>,
): void {
  mkdirSync(file('src'));
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 1;\n');
  writeFileSync(
    file('package.json'),
    JSON.stringify({
      name: 'prewarm-unit',
      private: true,
      type: 'module',
      packageManager: 'npm@11.6.1',
    }),
  );
  writeFileSync(
    file('tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        types: [],
        lib: ['es5'],
        module: 'NodeNext',
        strict: true,
      },
      include: ['src/**/*.ts'],
    }),
  );
}

async function createServiceFixture(
  options: {
    dependencies?: boolean;
    disabled?: boolean;
    chain?: boolean;
    knip?: boolean;
    monitor?: boolean;
    privateCompiler?: boolean;
  } = {},
) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-prewarm-unit-'));
  const root = realpathSync.native(temporary);
  const file = createFixturePathResolver(root);
  roots.push(root);

  mkdirSync(file('node_modules'));
  const manifest = createRequire(import.meta.url).resolve(
    'typescript/package.json',
  );
  const compiler = file('node_modules', 'typescript');
  if (options.privateCompiler)
    cpSync(path.dirname(manifest), compiler, {
      dereference: true,
      recursive: true,
    });
  else symlinkSync(path.dirname(manifest), compiler, 'junction');
  writeFileSync(
    file('package-lock.json'),
    '{"lockfileVersion":3,"packages":{"":{}}}',
  );
  if (options.chain) writeProjectChain(file);
  else writeSingleProject(file);
  if (options.dependencies) {
    mkdirSync(file('helpers'));
    writeFileSync(file('helpers', 'policy.cjs'), 'module.exports = false;\n');
    writeFileSync(file('helpers', 'extra.txt'), 'A\n');
    writeFileSync(
      file('limina.config.mjs'),
      "import {createRequire} from 'node:module'; const knip = createRequire(import.meta.url)('./helpers/policy.cjs'); export default { source: { knip }, cache: { dependencies: ['helpers/extra.txt'] } };\n",
    );
  } else if (options.knip) {
    writeFileSync(
      file('limina.config.mjs'),
      'export default { source: { knip: true } };\n',
    );
  } else {
    writeFileSync(
      file('limina.config.mjs'),
      options.disabled
        ? 'export default { cache: false };\n'
        : 'export default () => ({});\n',
    );
  }

  // These prewarm tests drive the journal at precise execution boundaries.
  // Keep real directory identities, watch plans and invalidation, but do not
  // race injected events or fixture teardown against the native subscription.
  // Native delivery is exercised separately in daemon-watch and packed smoke.
  vi.spyOn(watcherBackend, 'loadWatcherBackend').mockResolvedValue({
    subscribe: async () => ({ unsubscribe: async () => {} }),
  });
  let service: DaemonComputeService | undefined;
  const session = new WorkspaceSession((changed) => {
    service?.onWorkspaceInvalidated(changed);
  });
  const monitor = options.monitor ? new DaemonRuntimeMonitor(root) : undefined;
  service = new DaemonComputeService({
    monitor,
    root: endpoint(root).root,
    session,
  });
  cleanups.push(() => {
    service?.close();
    session.close();
    monitor?.close();
  });

  // Use a fresh Node loader like the CLI. Vitest's own hooks can hide the
  // module format and source and correctly make a fixture ineligible.
  const captureTransfer = async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `import { loadConfig } from './src/config/runner.ts';
         import { prepareDaemonConfigTransfer } from './src/preflight/config-observation.ts';
         const config = await loadConfig({ command: 'check', cwd: process.argv[1] });
         const transfer = prepareDaemonConfigTransfer(config);
         process.stdout.write(JSON.stringify({
           configHash: transfer.configHash,
           payload: transfer.payload.toString('base64'),
         }));`,
        root,
      ],
      {
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
        encoding: 'utf8',
      },
    );
    const parsed = JSON.parse(stdout) as {
      configHash: string;
      payload: string;
    };
    return {
      configBuffer: Buffer.from(parsed.payload, 'base64'),
      configHash: parsed.configHash,
    };
  };
  const { configBuffer, configHash } = await captureTransfer();
  return {
    captureTransfer,
    configBuffer,
    configHash,
    file,
    root,
    service,
    session,
  };
}

function bindGraph(
  {
    configBuffer,
    configHash,
    root,
    service,
  }: Awaited<ReturnType<typeof createServiceFixture>>,
  capability: 'graph:check' | 'graph:prepare' = 'graph:check',
) {
  return service.bindWorkspace(
    {
      config: configBuffer,
      configHash,
      rootDir: root,
      analysis: {
        force: false,
        profile: false,
        subscriptionCapabilities: [capability],
      },
    },
    new AbortController().signal,
  );
}

it('restores prepared coverage only while the cache and watches remain current', async () => {
  const { service, session, root, configBuffer, configHash } =
    await createServiceFixture();
  const bind = async (
    ...subscriptionCapabilities: ('graph:check' | 'source:check')[]
  ) => {
    await service.bindWorkspace(
      {
        config: configBuffer,
        configHash,
        rootDir: root,
        analysis: { force: false, profile: false, subscriptionCapabilities },
      },
      new AbortController().signal,
    );
    return service.status().prewarm.completed;
  };
  const full = () => bind('graph:check', 'source:check');
  expect(await bind('source:check')).toBe(1);
  expect(await full()).toBe(2);
  expect(await bind('source:check')).toBe(2);
  expect(await full()).toBe(2);
  const revision = session.changes.version;
  expect(await bind('source:check')).toBe(2);
  session.cache.clear();
  expect(await full()).toBe(3);
  expect(await bind('source:check')).toBe(3);
  const generation = session.cache.generation;
  const watches = session.watchGeneration;
  const context = await collectValidatedWorkspaceContext({
    config: receiveConfig(configBuffer),
    rawPackages: [
      {
        directory: root,
        manifest: { name: 'prewarm-unit' },
        name: 'prewarm-unit',
      },
    ],
  });
  await session.observeRegions(context, new WorkspaceRegionPathIndex(context));
  expect(session.hasCurrentRegions).toBe(true);
  expect(session.watchGeneration).not.toBe(watches);
  expect(session.cache.generation).toBe(generation);
  expect(session.changes.version).toBe(revision);
  expect(await full()).toBe(4);
});

it('reuses the last bound graph until a real edit is delivered and deduplicates timestamp-only saves', async () => {
  const fixture = await createServiceFixture();
  const { configBuffer, session, service, file } = fixture;
  const source = file('src', 'index.ts');
  await bindGraph(fixture);
  const before = service.status().prewarm;
  expect(before).toMatchObject({
    completed: 1,
    lastBatch: { full: 1, status: 'committed' },
  });
  const record = session.recordChange.bind(session);
  // Hold platform delivery until after the next foreground request.
  vi.spyOn(session, 'recordChange').mockImplementation((path, kind) => {
    if (path !== source) record(path, kind);
  });
  const later = new Date(Date.now() + 60_000);
  utimesSync(source, later, later);
  expect(session.matchesOrdinarySource(source)).toBe(true);
  record(source);
  expect(session.changes.version).toBe(before.consumedThrough);
  await bindGraph(fixture);
  expect(service.status().prewarm.attempts).toBe(before.attempts);
  const response = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: true,
      purpose: 'auto',
      subscriptionCapabilities: ['graph:check'],
    },
    new AbortController().signal,
  );
  expect(response.telemetry?.metrics).toContainEqual(
    expect.objectContaining({ key: 'daemon.prepare.reused' }),
  );
  service.releaseSnapshot(response.snapshotId);
  writeFileSync(source, 'export const value: number = 2;\n');
  await bindGraph(fixture);
  expect(service.status().prewarm).toMatchObject({
    completed: 1,
    attempts: 1,
    pending: false,
  });
  record(source);
  await bindGraph(fixture);
  expect(service.status().prewarm).toMatchObject({
    completed: 2,
    attempts: 2,
    pending: false,
    lastBatch: { overflow: false, files: 1, status: 'committed' },
  });
});

it('reuses read-only analysis across graph exports and projects the current view and imports', async () => {
  const { configBuffer, configHash, file, root, service } =
    await createServiceFixture({ chain: true });
  const signal = new AbortController().signal;
  await service.bindWorkspace(
    { config: configBuffer, configHash, rootDir: root },
    signal,
  );
  const collect = (view: 'source' | 'artifact') =>
    service.prepare(
      {
        canPublish: false,
        config: configBuffer,
        force: false,
        needGraphExport: { view },
        profile: true,
        purpose: 'complete',
        subscriptionCapabilities: ['dependency-graph'],
      },
      signal,
    );

  const cold = await collect('source');
  expect(cold.dependencyGraph?.edges).toMatchObject([
    { from: 'pkg:@impact/a', to: 'pkg:@impact/b' },
    { from: 'pkg:@impact/b', to: 'pkg:@impact/c' },
  ]);
  const warm = await collect('artifact');
  expect(warm.telemetry?.decisions).toContainEqual(
    expect.objectContaining({
      layer: 'analysis-snapshot',
      fact: expect.objectContaining({
        stage: 'adoption',
        outcome: 'adopted',
        origin: 'invocation-memory',
      }),
    }),
  );
  expect(warm.dependencyGraph).toMatchObject({ view: 'artifact', edges: [] });
  expect(warm.snapshotId).not.toBe(cold.snapshotId);
  writeFileSync(file('packages/a/src/index.ts'), 'export const value = 1;');
  expect((await collect('source')).dependencyGraph?.edges).toMatchObject([
    { from: 'pkg:@impact/b', to: 'pkg:@impact/c' },
  ]);
  expect(service.status().activeHandles).toBe(0);
  expect(existsSync(file('.limina', 'cache', 'analysis-v2'))).toBe(false);
});

it('does not watch output declarations and refreshes their artifact edges on explicit recovery', async () => {
  const fixture = await createServiceFixture({ chain: true });
  const { configBuffer, file, service, session } = fixture;
  const record = session.recordChange.bind(session);
  vi.spyOn(session, 'recordChange').mockImplementation(() => {});
  const manifest = file('packages/b/package.json');
  const config = file('packages/b/tsconfig.json');
  writeFileSync(file('packages/b/src/index.ts'), 'export const value = 1;');
  const originalManifest = JSON.parse(readFileSync(manifest, 'utf8'));
  const originalConfig = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(
    manifest,
    JSON.stringify({
      ...originalManifest,
      exports: { '.': './product/index.d.ts' },
    }),
  );
  writeFileSync(
    config,
    JSON.stringify({
      ...originalConfig,
      liminaOptions: { outputs: { outDir: './product' } },
    }),
  );
  mkdirSync(file('packages/b/product'));
  const declaration = file('packages/b/product/index.d.ts');
  const first = file('packages/b/product/first.d.ts');
  const second = file('packages/b/product/second.d.ts');
  for (const target of [first, second])
    writeFileSync(target, 'export declare const value: number;');
  writeFileSync(declaration, "export { value } from './first.js';");
  const finish = vi.spyOn(ProjectBatch.prototype, 'finish');
  const key = nativeCompilerPathPolicy().key;
  const check = async (selected: string, other: string) => {
    finish.mockClear();
    await bindGraph(fixture);
    const result = finish.mock.results.at(-1);
    if (result?.type !== 'return') throw new Error('Missing project batch.');
    const consumer = result.value.projects.get(
      file('packages/a/tsconfig.json'),
    );
    expect(result.value.owners.has(key(declaration))).toBe(false);
    expect(consumer?.paths.has(key(selected))).toBe(true);
    expect(consumer?.paths.has(key(other))).toBe(false);
    const { dependencyGraph } = await service.prepare(
      {
        canPublish: false,
        config: configBuffer,
        force: false,
        profile: false,
        purpose: 'complete',
        needGraphExport: { view: 'artifact' },
        subscriptionCapabilities: ['dependency-graph'],
      },
      new AbortController().signal,
    );
    expect(dependencyGraph?.edges).toMatchObject([
      {
        from: 'pkg:@impact/a',
        to: 'pkg:@impact/b',
        kind: 'artifact',
        evidence: [{ resolvedPath: 'packages/b/product/index.d.ts' }],
      },
    ]);
  };

  await check(first, second);
  writeFileSync(declaration, "export { value } from './second.js';");
  const before = session.changes.version;
  record(declaration);
  expect(session.changes.version).toBe(before);
  expect(session.watchedDirectories()).not.toContain(
    file('packages/b/product'),
  );
  // A known journal gap must still re-qualify every consumed declaration.
  record(undefined, 'unknown');
  await check(second, first);
});

it.each(['project', 'validation'] as const)(
  'discards every draft when an edit arrives at the %s boundary',
  async (point) => {
    const fixture = await createServiceFixture({ chain: true });
    const { session, service, file } = fixture;
    await bindGraph(fixture);
    const record = session.recordChange.bind(session);
    vi.spyOn(session, 'recordChange').mockImplementation(() => {});
    const pending = file('packages', 'a', 'src', 'index.ts');
    const arriving = file('packages', 'c', 'src', 'local.ts');
    const edit = () => {
      expect(service.status().prewarm.completed).toBe(1);
      writeFileSync(arriving, 'export const value: number = 3;\n');
      record(arriving);
    };
    if (point === 'project') {
      const collect = ProjectBatch.prototype.collected;
      vi.spyOn(ProjectBatch.prototype, 'collected').mockImplementationOnce(
        function (this: ProjectBatch, config) {
          collect.call(this, config);
          edit();
        },
      );
    } else {
      const validate =
        AnalysisCacheController.prototype.validateRemainingInputs;
      vi.spyOn(
        AnalysisCacheController.prototype,
        'validateRemainingInputs',
      ).mockImplementationOnce(async function (
        this: AnalysisCacheController,
        outputs,
      ) {
        await validate.call(this, outputs);
        edit();
      });
    }
    writeFileSync(pending, 'export const local = true;\n');
    record(pending);
    await bindGraph(fixture);
    expect(service.status().prewarm).toMatchObject({
      completed: 2,
      attempts: 3,
      failed: 0,
      preemptions: 1,
      pending: false,
      lastBatch: {
        status: 'committed',
        incremental: 2,
        reused: 1,
        files: 2,
        preemptions: 1,
        lookups: 0,
      },
    });
  },
);

async function waitForIdle(service: DaemonComputeService): Promise<void> {
  let state = service.status().prewarm;
  while (state.active || state.scheduled) {
    await delay(10);
    state = service.status().prewarm;
  }
}

it('keeps committed idle batches across trace drains until consumption, without joining separate streams', async () => {
  process.env.LIMINA_DAEMON_PREWARM = 'true';
  process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '0';
  const fixture = await createServiceFixture();
  const { configBuffer, configHash, file, root, service, session } = fixture;
  writeFileSync(file('src', 'other.ts'), 'export const other = 0;\n');

  const bind = async (command: 'proof' | 'graph', stream: string) => {
    const previous = session.changes.trace;
    const trace =
      previous?.id === stream ? previous : new IncrementalTrace(stream, root);
    session.changes.trace = trace;
    const local = new IncrementalTrace(command, root);
    trace.emit({
      kind: 'command-admitted',
      history: trace === previous ? 'continuation' : 'start',
      invocation: local.id,
      queueUs: 0,
      version: session.changes.version,
      generation: session.cache.generation,
    });
    const daemon = new DaemonGovernanceCollector(root);
    await runWithDaemonGovernanceCollector(daemon, () =>
      runWithIncrementalTrace(trace, async () => {
        if (command === 'graph') await bindGraph(fixture);
        else
          await service.bindWorkspace(
            { config: configBuffer, configHash, rootDir: root },
            new AbortController().signal,
          );
      }),
    );
    local.receiveDaemon(trace.drain());
    const client = new ClientGovernanceCollector();
    client.receiveDaemonProfile(daemon.snapshot());
    return client.snapshot(local.report()).daemonProfile?.batch;
  };
  const edit = async (name: string, value: number) => {
    const source = file('src', name);
    writeFileSync(source, `export const value = ${value};\n`);
    session.recordChange(source);
    await waitForIdle(service);
  };

  await bind('graph', 'first');
  await edit('index.ts', 2);
  expect(await bind('proof', 'first')).toMatchObject({
    batchConsumed: false,
    priorBackground: { kind: 'observed-in-trace', batches: 1 },
  });
  await edit('other.ts', 3);
  expect(await bind('graph', 'first')).toMatchObject({
    batchConsumed: true,
    priorBackground: {
      kind: 'observed-in-trace',
      batches: 2,
      files: { total: 2, items: ['src/index.ts', 'src/other.ts'] },
    },
  });
  expect((await bind('graph', 'first'))?.priorBackground.kind).toBe('none');

  await edit('index.ts', 4);
  expect((await bind('proof', 'second'))?.priorBackground.kind).toBe(
    'unobserved',
  );
  await edit('other.ts', 5);
  expect((await bind('graph', 'second'))?.priorBackground.kind).toBe(
    'unobserved',
  );

  await edit('index.ts', 6);
  session.changes.trace!.truncate();
  expect((await bind('proof', 'second'))?.priorBackground.kind).toBe(
    'unobserved',
  );
  await edit('other.ts', 7);
  expect((await bind('graph', 'second'))?.priorBackground.kind).toBe(
    'unobserved',
  );

  await edit('index.ts', 8);
  await service.bindWorkspace(
    {
      config: configBuffer,
      configHash,
      rootDir: root,
      analysis: {
        force: true,
        profile: false,
        subscriptionCapabilities: ['graph:check'],
      },
    },
    new AbortController().signal,
  );
  expect((await bind('graph', 'second'))?.priorBackground.kind).toBe('none');
});

it('prewarms read-only facts by default and releases every preflight', async () => {
  delete process.env.LIMINA_DAEMON_PREWARM;
  process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '30';
  const { configBuffer, file, service, session } = await createServiceFixture();

  const initial = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: true,
      purpose: 'complete',
      subscriptionCapabilities: ['graph:check', 'source:check', 'proof:check'],
    },
    new AbortController().signal,
  );
  expect(initial.telemetry?.metrics).toContainEqual(
    expect.objectContaining({ key: 'snapshot.delta-bytes' }),
  );
  service.releaseSnapshot(initial.snapshotId);

  expect(service.status()).toMatchObject({
    activeHandles: 0,
    prewarm: { enabled: true, bound: true, pending: false },
  });
  session.recordChange(file('.limina', 'manifest.json'));
  session.recordChange(file('calls'));
  expect(service.status().prewarm).toMatchObject({
    active: false,
    completed: 0,
    scheduled: false,
  });

  // Rapid edits cancel previous pending timers and produce a single read-only refresh.
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 2;\n');
  session.recordChange(file('src', 'index.ts'));
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 3;\n');
  session.recordChange(file('src', 'index.ts'));

  await waitForIdle(service);
  expect(service.status()).toMatchObject({
    activeHandles: 0,
    prewarm: { active: false, completed: 1 },
  });
  const before = session.cache.status();
  expect(before.entries).toBeGreaterThan(0);
  expect(existsSync(file('.limina', 'manifest.json'))).toBe(false);
  const warmReply = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: true,
      purpose: 'complete',
      subscriptionCapabilities: ['graph:check', 'source:check', 'proof:check'],
    },
    new AbortController().signal,
  );
  service.releaseSnapshot(warmReply.snapshotId);
  expect(warmReply.snapshotId).not.toBe(initial.snapshotId);
  expect(session.cache.status().hits).toBeGreaterThan(before.hits!);
  expect(service.status()).toMatchObject({ activeHandles: 0 });
});

async function prepareGraph(
  { configBuffer, service }: Awaited<ReturnType<typeof createServiceFixture>>,
  isForced = false,
) {
  const response = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: isForced,
      profile: false,
      purpose: 'complete',
      subscriptionCapabilities: ['graph:check'],
    },
    new AbortController().signal,
  );
  service.releaseSnapshot(response.snapshotId);
  return response;
}

it('preserves deferred preparation errors for the task without copying their text into the daemon profile', async () => {
  const fixture = await createServiceFixture();
  const { configBuffer, configHash, file, root, service } = fixture;
  writeFileSync(file('tsconfig.json'), '{"extends":"./private-parent.json"}');
  const collector = new DaemonGovernanceCollector(root);
  service.admitCommand(vi.fn(), true);
  try {
    await runWithDaemonGovernanceCollector(collector, () =>
      service.bindWorkspace(
        {
          config: configBuffer,
          configHash,
          rootDir: root,
          deferPreparationFailure: true,
          analysis: {
            force: false,
            profile: true,
            subscriptionCapabilities: ['graph:check'],
          },
        },
        new AbortController().signal,
      ),
    );
    await expect(prepareGraph(fixture)).rejects.toThrow(/private-parent.json/u);
    const profile = collector.snapshot();
    expect(profile.batch.deferredFailure).toBeDefined();
    expect(JSON.stringify(profile)).not.toContain('private-parent.json');
  } finally {
    service.endCommand(false);
  }
});

it('rechecks membership when a direct prepare has no CLI binding or watch event', async () => {
  const fixture = await createServiceFixture({ chain: true });
  const { file } = fixture;
  const member = file('packages', 'd');
  const config = file('packages', 'd', 'tsconfig.json');
  const initial = await prepareGraph(fixture);
  expect(initial.workspaceContext?.sourceConfigPaths).not.toContain(config);
  mkdirSync(file('packages', 'd', 'src'), { recursive: true });
  writeFileSync(file('packages', 'd', 'package.json'), '{"name":"@impact/d"}');
  writeFileSync(file('packages', 'd', 'src', 'index.ts'), 'export {};');
  writeFileSync(config, '{"extends":"./absent-parent.json"}');

  await expect(prepareGraph(fixture)).rejects.toThrow(/absent-parent.json/u);
  writeFileSync(config, readFileSync(file('packages', 'c', 'tsconfig.json')));
  const repaired = await prepareGraph(fixture);
  expect(repaired.workspaceContext?.sourceConfigPaths).toContain(config);
  rmSync(member, { recursive: true });
  const removed = await prepareGraph(fixture);
  expect(removed.workspaceContext?.sourceConfigPaths).toEqual(
    initial.workspaceContext?.sourceConfigPaths,
  );
});

it.each(['entry touch', 'import replacement'])(
  'keeps subsequent graph requests warm after a byte-identical config %s',
  async (edit) => {
    const fixture = await createServiceFixture({ monitor: true });
    const { captureTransfer, file, root, service, session } = fixture;
    const imported = file('policy.mjs');
    const time = new Date(1_700_000_000_000);
    if (edit === 'import replacement') {
      writeFileSync(imported, 'export default {};\n');
      writeFileSync(
        file('limina.config.mjs'),
        "export { default } from './policy.mjs';\n",
      );
      // Use a whole second so the new inode can retain exactly the old mtime.
      utimesSync(imported, time, time);
    }
    const initial =
      edit === 'import replacement' ? await captureTransfer() : fixture;
    expect(initial.configHash.startsWith('unqualified:')).toBe(false);
    await bindGraph({ ...fixture, ...initial });
    const version = session.changes.version;

    if (edit === 'entry touch') {
      utimesSync(file('limina.config.mjs'), time, time);
    } else {
      const replacement = file('replacement.mjs');
      writeFileSync(replacement, readFileSync(imported));
      utimesSync(replacement, time, time);
      renameSync(replacement, imported);
    }
    const current = { ...fixture, ...(await captureTransfer()) };
    expect(current.configHash).toBe(initial.configHash);
    expect(current.configBuffer.equals(initial.configBuffer)).toBe(false);
    if (edit === 'entry touch') {
      await service.bindWorkspace(
        {
          config: current.configBuffer,
          configHash: current.configHash,
          rootDir: root,
        },
        new AbortController().signal,
      );
      expect(service.restartBinding()?.config).toEqual(current.configBuffer);
    }
    await bindGraph(current);
    await prepareGraph(current);

    for (let index = 0; index < 2; index++) {
      expect(await bindGraph(current)).toMatchObject({
        analysis: { mode: 'warm' },
        reset: false,
      });
      expect((await prepareGraph(current)).computeSummary).toBeUndefined();
    }
    expect(service.status().configResets).toBe(0);
    expect(session.changes.version).toBe(version);
  },
);

it('rejects a changed configuration module under an earlier binding hash', async () => {
  const fixture = await createServiceFixture();
  await bindGraph(fixture);
  writeFileSync(fixture.file('limina.config.mjs'), 'export default {};\n');
  const next = await fixture.captureTransfer();
  expect(next.configHash).not.toBe(fixture.configHash);
  await expect(
    bindGraph({ ...fixture, configBuffer: next.configBuffer }),
  ).rejects.toThrow('Configuration transfer does not match');
  expect(await bindGraph({ ...fixture, ...next })).toMatchObject({
    reset: true,
  });
});

it('drops idle work when the active loader environment differs from the bound request', async () => {
  const fixture = await createServiceFixture();
  const { file, service, session } = fixture;
  await prepareGraph(fixture);
  expect(service.status().prewarm.bound).toBe(true);
  try {
    vi.stubEnv('TERM', `${process.env.TERM ?? ''}-changed`);
    writeFileSync(file('src', 'index.ts'), 'export const value: number = 2;\n');
    session.recordChange(file('src', 'index.ts'));
    await waitForIdle(service);
    expect(service.status().prewarm).toMatchObject({
      attempts: 1,
      bound: false,
      completed: 0,
      invalidated: 1,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(['disabled', 'force', 'cache:false'])(
  'keeps changes passive for %s',
  async (scenario) => {
    process.env.LIMINA_DAEMON_PREWARM =
      scenario === 'disabled' ? 'false' : 'true';
    const fixture = await createServiceFixture({
      disabled: scenario === 'cache:false',
    });
    const { file, service, session } = fixture;
    await prepareGraph(fixture, scenario === 'force');
    const before = session.changes.version;
    writeFileSync(file('src', 'index.ts'), 'export const value: number = 3;\n');
    session.recordChange(file('src', 'index.ts'));
    expect(session.changes.since(before).files).toEqual([
      file('src', 'index.ts'),
    ]);
    expect(service.status()).toMatchObject({
      activeHandles: 0,
      prewarm: {
        active: false,
        enabled: scenario !== 'disabled',
        bound: scenario === 'disabled',
        scheduled: false,
        completed: 0,
      },
    });
  },
);

it('rechecks lazy Source probes after Graph replaces their watch plan', async () => {
  const fixture = await createServiceFixture();
  const { configBuffer, configHash, root, service, session, file } = fixture;
  const asset = file('src', 'theme.css');
  writeFileSync(asset, 'body {}');
  writeFileSync(
    file('src', 'index.ts'),
    "import './theme.css'; export const n = 1;",
  );
  writeFileSync(file('src', 'env.d.ts'), "declare module '*.css';");
  const signal = new AbortController().signal;
  const resource = async (checkId: string) => {
    await service.bindWorkspace(
      {
        config: configBuffer,
        configHash,
        rootDir: root,
        analysis: {
          force: false,
          profile: false,
          subscriptionCapabilities: ['source:check'],
        },
      },
      signal,
    );
    const { payload: manifest } = await service.readGovernanceData(
      { checkId, kind: 'source-projects-manifest', cache: true },
      signal,
    );
    if (!('projects' in manifest)) throw new Error('Missing Source directory.');
    const { payload } = await service.readGovernanceData(
      {
        kind: 'source-project-facts',
        checkId,
        graphVersion: manifest.graphVersion,
        includeImports: true,
        targets: [file('tsconfig.json')],
      },
      signal,
    );
    if (!('rows' in payload)) throw new Error('Missing Source facts.');
    return payload.rows[0]?.imports[0]?.resources?.[0]?.physical.kind;
  };
  expect(await resource('initial')).toBe('file');
  await bindGraph(fixture);
  rmSync(asset);
  session.recordChange(asset, 'deleted');
  expect(await resource('missing')).toBe('missing');
  const before = session.changes.version;
  writeFileSync(asset, 'body {}');
  session.recordChange(asset, 'created');
  expect(session.changes.since(before).files).toContain(asset);
  expect(await resource('restored')).toBe('file');
});

it('observes membership directories and resets prewarm on configHash change', async () => {
  process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '60000';
  const fixture = await createServiceFixture({ dependencies: true });
  const {
    captureTransfer,
    configBuffer,
    configHash,
    file,
    root,
    service,
    session,
  } = fixture;
  await service.bindWorkspace(
    { config: configBuffer, configHash, rootDir: root },
    new AbortController().signal,
  );
  await prepareGraph(fixture);
  // An uncovered TypeScript file can appear in any eligible folder.
  expect(session.watchedDirectories()).toContain(file('helpers'));

  writeFileSync(file('helpers', 'extra.txt'), 'B\n');
  const next = await captureTransfer();
  expect(next.configHash).not.toBe(configHash);

  writeFileSync(file('src', 'index.ts'), 'export const value: number = 4;\n');
  session.recordChange(file('src', 'index.ts'));
  expect(service.status().prewarm.scheduled).toBe(true);

  const bound = await service.bindWorkspace(
    { config: next.configBuffer, configHash: next.configHash, rootDir: root },
    new AbortController().signal,
  );
  expect(bound).toEqual({
    analysis: { durationMs: 0, mode: 'cold' },
    configHash: next.configHash,
    reset: true,
  });
  expect(service.status()).toMatchObject({
    boundConfigHash: next.configHash,
    configResets: 1,
    prewarm: {
      bound: false,
      invalidated: 1,
      scheduled: false,
      attempts: 0,
    },
  });

  // Re-binding the same configHash does not trigger another reset.
  const same = await service.bindWorkspace(
    { config: next.configBuffer, configHash: next.configHash, rootDir: root },
    new AbortController().signal,
  );
  expect(same).toEqual({
    analysis: { durationMs: 0, mode: 'warm' },
    configHash: next.configHash,
    reset: false,
  });
  expect(service.status().configResets).toBe(1);
});

it('does not consume an edit arriving during an older speculative pass', async () => {
  const fixture = await createServiceFixture();
  const { file, service, session } = fixture;
  await prepareGraph(fixture);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 5;\n');
  session.recordChange(file('src', 'index.ts'));
  vi.advanceTimersByTime(150);
  expect(service.status().prewarm.active).toBe(true);
  session.recordChange(file('src', 'new.ts'), 'created');
  vi.useRealTimers();
  await waitForIdle(service);
  expect(service.status().prewarm).toMatchObject({
    aborts: 1,
    attempts: 2,
    completed: 1,
    consumedThrough: session.changes.version,
    pending: false,
  });
});

it('receives edits while staging project scopes and abandons the partial index', async () => {
  const fixture = await createServiceFixture();
  const { file, service, session } = fixture;
  await prepareGraph(fixture);
  const events: string[] = [];
  const save = (value: number) => {
    const target = file('src', 'index.ts');
    writeFileSync(target, `export const value: number = ${value};\n`);
    session.recordChange(target);
  };
  const remember = AnalysisCacheStore.prototype.remember;
  vi.spyOn(AnalysisCacheStore.prototype, 'remember').mockImplementationOnce(
    async function (this: AnalysisCacheStore, cache) {
      setImmediate(() => {
        events.push('edit');
        save(3);
      });
      await remember.call(this, cache);
      events.push('finished');
    },
  );
  save(2);
  await waitForIdle(service);
  expect(events).toEqual(['edit', 'finished']);
  expect(service.status().prewarm).toMatchObject({
    attempts: 2,
    preemptions: 1,
    completed: 1,
    consumedThrough: session.changes.version,
    pending: false,
  });
  expect(session.cache.status().stagedBytes).toBe(0);
});

it('retains an edit across foreground cancellation until the next idle turn', async () => {
  const fixture = await createServiceFixture();
  const { file, service, session } = fixture;
  await prepareGraph(fixture);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  service.setActiveClients(1);
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 6;\n');
  session.recordChange(file('src', 'index.ts'));
  expect(service.status().prewarm).toMatchObject({
    pending: true,
    scheduled: false,
  });
  service.setActiveClients(0);
  vi.advanceTimersByTime(150);
  expect(service.status().prewarm.active).toBe(true);
  service.setActiveClients(1);
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 7;\n');
  session.recordChange(file('src', 'index.ts'));
  vi.useRealTimers();
  await waitForIdle(service);
  expect(service.status().prewarm).toMatchObject({
    active: false,
    pending: true,
    aborts: 1,
    preemptions: 1,
    completed: 0,
  });
  service.setActiveClients(0);
  await waitForIdle(service);
  expect(service.status().prewarm).toMatchObject({
    active: false,
    pending: false,
    completed: 1,
    consumedThrough: session.changes.version,
  });
});

it('keeps explicit prewarm available at high RSS', async () => {
  process.env.LIMINA_DAEMON_PREWARM = 'true';
  process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '20';
  const { configBuffer, file, service, session } = await createServiceFixture();

  const initial = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: false,
      purpose: 'complete',
      subscriptionCapabilities: ['graph:check'],
    },
    new AbortController().signal,
  );
  service.releaseSnapshot(initial.snapshotId);

  vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(12 * 1024 ** 3);
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 42;\n');
  session.recordChange(file('src', 'index.ts'));
  await waitForIdle(service);
  expect(service.status().prewarm.completed).toBeGreaterThan(0);
});

async function coldGraphBatch() {
  const fixture = await createServiceFixture();
  const { service, configBuffer, root } = fixture;
  service.admitCommand(vi.fn(), true);
  await bindGraph(fixture, 'graph:prepare');
  expect(service.status().prewarm).toMatchObject({
    attempts: 1,
    completed: 1,
    lastBatch: { version: 0, status: 'committed' },
  });
  const prepare = async (
    canPublish: boolean,
    signal = new AbortController().signal,
  ) => {
    const observer = new AnalysisObserver('daemon.request', performance.now());
    const response = await runWithProfile(observer, () =>
      service.prepare(
        {
          canPublish,
          config: configBuffer,
          force: false,
          profile: true,
          purpose: 'complete',
          subscriptionCapabilities: ['graph:prepare'],
        },
        signal,
      ),
    );
    expect(response.computeSummary).toBeUndefined();
    return {
      ...response,
      reusedBlocks: sumMetric(
        observer.snapshot().metrics,
        'daemon.consumer.publication.reused-blocks',
      ),
    };
  };
  return {
    ...fixture,
    namespace: createLiminaArtifactNamespace({ generation: 1, rootDir: root }),
    prepare,
  };
}

it('publishes cold graph blocks once and keeps the acknowledged records after prewarm eviction', async () => {
  const { service, session, namespace, prepare, configBuffer, file } =
    await coldGraphBatch();
  const first = await prepare(true);
  const publication = first.cachePublication;
  if (publication?.kind !== 'write') throw new Error('Expected a cold write.');
  const { header, storage } = publication.index;
  expect(storage.blocks.length).toBeGreaterThan(1);
  expect(first.reusedBlocks).toBe(storage.blocks.length);
  expect(publication.baseline.kind).toBe('absent');
  expect(header.baselineTime).toBeGreaterThan(0);
  expect(existsSync(file('.limina', 'cache', 'analysis-v2'))).toBe(false);

  const second = await prepare(true);
  const rival = second.cachePublication;
  if (rival?.kind !== 'write') throw new Error('Expected a competing write.');
  expect(second.reusedBlocks).toBe(0);
  expect(rival.index.header.revision).not.toBe(header.revision);
  expect(rival.index.storage).toStrictEqual(storage);
  expect(storage.blocks[0]?.kind).toBe('ledger');
  expect(publication.deferred).toBeUndefined();
  expect(publication.blocks.keys().toArray()).toStrictEqual(
    rival.blocks.keys().toArray(),
  );
  expect(rival.index.configModules).toStrictEqual(
    publication.index.configModules,
  );
  for (const { digest, bytes } of storage.blocks) {
    const content = publication.blocks.get(digest);
    expect(content?.byteLength).toBe(bytes);
    expect(Buffer.from(content!).equals(rival.blocks.get(digest)!)).toBe(true);
  }
  const writer = { assertCurrent: () => {}, namespace };
  const committed = await publishDetachedAnalysisCache({
    ...writer,
    publication,
  });
  expect(committed.published).toBe(true);
  expect(
    (await publishDetachedAnalysisCache({ ...writer, publication: rival }))
      .published,
  ).toBe(false);
  expect(
    service.commitPublication({
      snapshotId: first.snapshotId,
      publishedIndexBytes: committed.publishedIndexBytes!,
    }),
  ).toBe(true);
  service.releaseSnapshot(first.snapshotId);
  service.releaseSnapshot(second.snapshotId, true);
  session.cache.run(() => {}, 'prewarm');
  const observer = new AnalysisObserver('reopen', performance.now());
  const reopened = runWithProfile(observer, () =>
    session.cache.run(
      () => new AnalysisCacheController(receiveConfig(configBuffer), namespace),
    ),
  );
  expect(reopened.cache.previous?.header.revision).toBe(header.revision);
  expect(
    sumMetric(observer.snapshot().metrics, 'daemon.restored-blocks'),
  ).toBeGreaterThanOrEqual(storage.blocks.length);
  expect(sumMetric(observer.snapshot().metrics, 'daemon.decoded-blocks')).toBe(
    0,
  );
});

it.each(['read-only request', 'resident eviction', 'aborted request'])(
  're-encodes the cold graph after %s without losing publication data',
  async (interruption) => {
    const { service, session, namespace, prepare, configBuffer } =
      await coldGraphBatch();
    if (interruption === 'read-only request') {
      const read = await prepare(false);
      expect(read.cachePublication).toBeUndefined();
      service.releaseSnapshot(read.snapshotId);
    } else if (interruption === 'aborted request') {
      const reason = new Error('Client disconnected before prepare.');
      await expect(prepare(true, AbortSignal.abort(reason))).rejects.toBe(
        reason,
      );
      expect(service.status().activeHandles).toBe(0);
    } else {
      const before = session.cache.status().evictions;
      session.cache.run(() => {}, 'prewarm');
      expect(session.cache.status().evictions).toBeGreaterThan(before);
    }
    const writer = await prepare(true);
    expect(writer.reusedBlocks).toBe(0);
    const publication = writer.cachePublication;
    if (publication?.kind !== 'write')
      throw new Error('Expected a staged write.');
    const result = await publishDetachedAnalysisCache({
      namespace,
      publication,
      assertCurrent: () => {},
    });
    expect(result.published).toBe(true);
    service.releaseSnapshot(writer.snapshotId);
    const disk = new AnalysisCacheController(
      receiveConfig(configBuffer),
      namespace,
    );
    expect(disk.cache.previous?.header.revision).toBe(
      publication.index.header.revision,
    );
  },
);

it('refuses commitPublication retention after generation drift and commits cleanly when current', async () => {
  process.env.LIMINA_DAEMON_PREWARM = 'false';
  const { configBuffer, file, root, service, session } =
    await createServiceFixture();
  const namespace = createLiminaArtifactNamespace({
    generation: 1,
    rootDir: root,
  });

  // First prepare + foreground detached publication + matching commit succeeds.
  const first = await service.prepare(
    {
      canPublish: true,
      config: configBuffer,
      force: false,
      profile: true,
      purpose: 'complete',
      subscriptionCapabilities: ['graph:check', 'source:check', 'proof:check'],
    },
    new AbortController().signal,
  );
  expect(first.cachePublication?.kind).toBe('write');
  expect(first.telemetry?.metrics).toBeDefined();
  expect(first.telemetry?.metrics).not.toContainEqual(
    expect.objectContaining({ key: 'snapshot.delta-bytes' }),
  );
  const firstPublished = await publishDetachedAnalysisCache({
    assertCurrent: () => {},
    namespace,
    publication: first.cachePublication!,
  });
  expect(firstPublished.published).toBe(true);
  expect(firstPublished.publishedIndexBytes).toBeDefined();
  expect(
    service.commitPublication({
      publishedIndexBytes: firstPublished.publishedIndexBytes!,
      snapshotId: first.snapshotId,
    }),
  ).toBe(true);
  service.releaseSnapshot(first.snapshotId);

  // Second prepare followed by a watcher invalidation before commit must NOT retain staged rows.
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 99;\n');
  session.recordChange(file('src', 'index.ts'));
  const second = await service.prepare(
    {
      canPublish: true,
      config: configBuffer,
      force: false,
      profile: false,
      purpose: 'complete',
      subscriptionCapabilities: ['graph:check', 'source:check', 'proof:check'],
    },
    new AbortController().signal,
  );
  expect(second.cachePublication?.kind).toBe('write');
  const secondPublished = await publishDetachedAnalysisCache({
    assertCurrent: () => {},
    namespace,
    publication: second.cachePublication!,
  });
  expect(secondPublished.published).toBe(true);
  expect(secondPublished.publishedIndexBytes).toBeDefined();

  // Advance cache generation via invalidation before commitPublication arrives.
  session.cache.clear();
  expect(
    service.commitPublication({
      publishedIndexBytes: secondPublished.publishedIndexBytes!,
      snapshotId: second.snapshotId,
    }),
  ).toBe(false);
  service.releaseSnapshot(second.snapshotId);
});

it.each([
  {
    input: 'c/src/index.ts',
    content: "export { value } from './local.js'; // new body\n",
    collected: 1,
  },
  {
    input: 'c/src/local.ts',
    content: 'export const value: number = 2;\n',
    collected: 1,
  },
  {
    input: 'c/src/local.ts',
    content: "export { value } from './provider.js';\n",
    collected: 1,
    missed: true,
  },
  {
    input: 'c/src/added.ts',
    content: 'export const added = 1;\n',
    collected: 1,
    missed: true,
  },
  {
    input: 'b/src/index.ts',
    content: 'export const value: number = 1;\n',
    collected: 2,
    missed: true,
  },
  {
    input: 'c/tsconfig.json',
    content: JSON.stringify({
      compilerOptions: {
        types: [],
        lib: ['es5'],
        module: 'NodeNext',
        strict: true,
        noEmit: true,
        noUnusedLocals: true,
      },
      include: ['src/**/*.ts'],
    }),
    collected: 1,
  },
])(
  'stops a prewarmed chain at $collected of 3 projects after editing $input',
  async ({ input, content, collected, missed }) => {
    process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '20';
    const { configBuffer, file, service, session } = await createServiceFixture(
      { chain: true },
    );
    const signal = new AbortController().signal;
    const prepare = (shouldForce = false) =>
      service.prepare(
        {
          canPublish: false,
          config: configBuffer,
          force: shouldForce,
          profile: false,
          purpose: 'complete',
          subscriptionCapabilities: ['graph:check', 'source:check'],
        },
        signal,
      );
    const first = await prepare();
    service.releaseSnapshot(first.snapshotId);
    const leaf = file('packages', input);
    if (existsSync(leaf))
      writeFileSync(leaf, `${readFileSync(leaf, 'utf8')}\n`);
    session.recordChange(leaf);
    await waitForIdle(service);
    expect(service.status().prewarm.completed).toBeGreaterThan(0);
    service.setActiveClients(1);
    const before = service.status();
    // A missed watch event must not hide a new resolution inside the provider.
    writeFileSync(leaf, content);
    if (!missed) session.recordChange(leaf);
    const configVersion = effectiveConfigVersion(receiveConfig(configBuffer));
    const collect = async (shouldForce: boolean) => {
      const { snapshotId, generation } = await prepare(shouldForce);
      if (!shouldForce) {
        const after = service.status();
        if (missed) {
          expect(after.prewarm.completed).toBe(before.prewarm.completed);
        } else {
          expect(after.prewarm).toMatchObject({
            completed: before.prewarm.completed + 1,
            lastBatch: {
              reused: 3 - collected,
              status: 'committed',
            },
          });
          const batch = after.prewarm.lastBatch!;
          expect((batch.full ?? 0) + (batch.incremental ?? 0)).toBe(collected);
          // A delivered edit is flushed by prepare. Count actual Source fact
          // collection in that pass instead of assuming it happens on open.
          expect(after.governance.precomputed).toBe(
            before.governance.precomputed! + collected,
          );
        }
      }
      const signatures = new Map<string, string>();
      for (const domain of ['graph', 'source'] as const) {
        const plan = await service.openFacts(
          { domain, configVersion, snapshotId, generation },
          signal,
        );
        expect(plan.metrics, domain).toMatchObject({
          visited: 3,
          // Idle prewarm precomputes source facts only; graph open-facts stays on-demand.
          // With no event the foreground must collect the affected Source rows.
          ...(domain === 'source'
            ? {
                adopted: shouldForce ? 0 : missed ? 3 - collected : 3,
                collected: shouldForce ? 3 : missed ? collected : 0,
              }
            : { adopted: 0 }),
        });
        const page = service.readFactPage({ ...plan, offset: 0 });
        for (const facts of [...page.graphFacts, ...page.sourceFacts]) {
          if (!('digest' in facts) || !facts.digest)
            throw new Error('Missing project facts');
          signatures.set(domain + facts.projectPath, facts.digest);
        }
      }
      service.releaseSnapshot(snapshotId);
      expect(signatures.size).toBe(6);
      return signatures;
    };
    expect(await collect(false)).toEqual(await collect(true));
  },
);

it.each(['unchanged', 'retimed', 'unverified'])(
  'binds Graph receipts to the verified generated config (%s)',
  async (change) => {
    const fixture = await createServiceFixture();
    const { file, service, root } = fixture;
    const resolve = createRequire(import.meta.url);
    for (const packageName of ['vue', 'vue-tsc'])
      symlinkSync(
        path.dirname(resolve.resolve(`${packageName}/package.json`)),
        file('node_modules', packageName),
        'junction',
      );
    writeFileSync(
      file('limina.config.mjs'),
      "export default { regions: { checkers: { 'vue-tsc': { include: ['tsconfig.json'] } } } };\n",
    );
    const transfer = await fixture.captureTransfer();
    const apply = materialization.materializePreparedGraphArtifacts;
    let didWrite = false;
    vi.spyOn(
      materialization,
      'materializePreparedGraphArtifacts',
    ).mockImplementationOnce(async (...arguments_) => {
      const result = await apply(...arguments_);
      if (result === 'needs-replan') throw new Error('Unexpected replan');
      const generated = result.plan.changes.find(
        (row) =>
          row.status === 'create' &&
          row.artifact.path.endsWith('/tsconfig.dts.json'),
      );
      if (generated?.status !== 'create')
        throw new Error('No generated config');
      didWrite = true;
      if (change === 'retimed') {
        // Change only file metadata after the content check and before the
        // daemon sees the write result. Restatting here would hide the edit.
        const before = new Date(Date.now() - 60_000);
        utimesSync(generated.artifact.path, before, before);
      }
      return change === 'unverified'
        ? { ...result, verified: undefined }
        : result;
    });
    const { signal, full } = await installFullGraph({
      ...fixture,
      ...transfer,
    });
    expect(didWrite).toBe(true);
    service.admitCommand(vi.fn());
    const first = await service.requestGovernanceTask(
      graphRule('routes'),
      signal,
    );
    const wasAccepted = service.reportGovernanceTask(
      graphSuccess('routes', first),
    );
    expect(wasAccepted).toBe(change === 'unchanged');
    service.endCommand(false);
    const before = service.status().prewarm.completed;
    for (const capabilities of [['source:check'] as const, full]) {
      await service.bindWorkspace(
        {
          rootDir: root,
          config: transfer.configBuffer,
          configHash: transfer.configHash,
          analysis: {
            force: false,
            profile: false,
            subscriptionCapabilities: capabilities,
          },
        },
        signal,
      );
    }
    expect(service.status().prewarm.completed - before).toBe(
      wasAccepted ? 0 : 1,
    );
  },
);

async function installFullGraph({
  configBuffer,
  configHash,
  root,
  service,
}: Awaited<ReturnType<typeof createServiceFixture>>) {
  const signal = new AbortController().signal;
  const full = [
    'graph:check',
    'source:check',
    'proof:check',
    'checker:build',
    'checker:typecheck',
  ] as const;
  const base = {
    canPublish: false,
    config: configBuffer,
    force: false,
    profile: true,
    purpose: 'auto',
  } as const;
  await service.bindWorkspace(
    {
      config: configBuffer,
      configHash,
      rootDir: root,
      analysis: {
        force: false,
        profile: false,
        subscriptionCapabilities: full,
      },
    },
    signal,
  );
  const first = await service.prepare(
    { ...base, subscriptionCapabilities: full },
    signal,
  );
  expect(first.graphRoute).toBeDefined();
  await service.materializeArtifacts({ snapshotId: first.snapshotId }, signal);
  service.releaseSnapshot(first.snapshotId);

  return { base, first, full, signal };
}

it('rebuilds Checker when a previously observed compiler changes without a journal event', async () => {
  const fixture = await createServiceFixture({
    monitor: true,
    privateCompiler: true,
  });
  const { file, service, session } = fixture;
  mkdirSync(file('.limina'));
  const { base, signal } = await installFullGraph(fixture);
  const compiler = file('node_modules/typescript/lib/_tsc.js');
  expect(toPortablePath(realpathSync.native(compiler))).toBe(compiler);
  const stat = lstatSync(compiler);
  expect(stat.nlink).toBe(1);
  utimesSync(compiler, stat.atime, new Date(stat.mtimeMs + 60_000));

  const current = await service.prepare(
    { ...base, subscriptionCapabilities: ['checker:build'] },
    signal,
  );
  expect(session.changes.version).toBe(0);
  expect(current.computeSummary).toBeDefined();
  expect(current.graph?.governedSources.get('tsc')?.size).toBe(1);
  expect(current.cachePublication).toBeUndefined();
  service.releaseSnapshot(current.snapshotId);
});

it('discovers an explicitly selected project under an output name without a journal event', async () => {
  const fixture = await createServiceFixture();
  const { captureTransfer, file, service, session } = fixture;
  mkdirSync(file('.limina'));
  writeFileSync(
    file('limina.config.mjs'),
    "export default { regions: { checkers: { tsc: { include: ['tsconfig.json', 'src/.tsbuild/tsconfig.json'] } } } };\n",
  );
  const { base, signal } = await installFullGraph({
    ...fixture,
    ...(await captureTransfer()),
  });
  const added = file('src/.tsbuild/tsconfig.json');
  mkdirSync(file('src/.tsbuild'));
  writeFileSync(added, JSON.stringify({ files: ['new.ts'] }));
  writeFileSync(file('src/.tsbuild/new.ts'), 'export const added = 1;');

  const current = await service.prepare(
    { ...base, subscriptionCapabilities: ['checker:build'] },
    signal,
  );
  expect(session.changes.version).toBe(0);
  expect(current.workspaceContext?.sourceConfigPaths).toContain(added);
  expect(current.graph?.governedSources.get('tsc')?.has(added)).toBe(true);
  expect(current.cachePublication).toBeUndefined();
  service.releaseSnapshot(current.snapshotId);
});

it('lends an installed graph to Checker without lending governance facts or replacing the full batch', async () => {
  const fixture = await createServiceFixture({ chain: true, knip: true });
  const { configBuffer, file, service } = fixture;
  mkdirSync(file('.limina'));
  const dormant = file('packages/a/dormant/nested');
  mkdirSync(dormant, { recursive: true });
  const time = 1_700_000_000;
  utimesSync(dormant, time, time);
  const { base, first, full, signal } = await installFullGraph(fixture);
  expect(first.graph?.generatedKnipConfigs.length).toBeGreaterThan(0);

  const configVersion = effectiveConfigVersion(receiveConfig(configBuffer));
  const checker = ['checker:build', 'checker:typecheck'] as const;
  for (const subscriptionCapabilities of [
    checker,
    ['checker:build'],
  ] as const) {
    const narrow = await service.prepare(
      { ...base, subscriptionCapabilities },
      signal,
    );
    expect(narrow.telemetry?.metrics).toContainEqual(
      expect.objectContaining({ key: 'daemon.prepare.reused' }),
    );
    expect(narrow.snapshotId).not.toBe(first.snapshotId);
    expect(narrow.cachePublication).toBeUndefined();
    expect(narrow.graph).toMatchObject({
      changed: false,
      generatedKnipConfigs: [],
      generatedKnipDiagnostics: [],
      artifactPlan: { baseRevision: first.graph?.artifactPlan.desiredRevision },
    });
    if (subscriptionCapabilities === checker)
      expect(narrow.graphRoute).toEqual(first.graphRoute);
    else expect(narrow).not.toHaveProperty('graphRoute');
    for (const domain of ['source', 'graph'] as const) {
      await expect(
        service.openFacts(
          {
            configVersion,
            domain,
            generation: narrow.generation,
            snapshotId: narrow.snapshotId,
          },
          signal,
        ),
      ).rejects.toThrow('Unsubscribed');
    }
    service.releaseSnapshot(narrow.snapshotId);
  }

  const back = await service.prepare(
    { ...base, canPublish: true, subscriptionCapabilities: full },
    signal,
  );
  expect(back.computeSummary).toBeUndefined();
  expect(back.cachePublication?.kind).toBe('write');
  expect(back.graph?.generatedKnipConfigs).toEqual(
    first.graph?.generatedKnipConfigs,
  );
  service.releaseSnapshot(back.snapshotId);

  const added = file('packages/a/dormant/nested/tsconfig.json');
  writeFileSync(added, JSON.stringify({ files: ['index.ts'] }));
  writeFileSync(
    file('packages/a/dormant/nested/index.ts'),
    'export const added = 1;',
  );
  utimesSync(dormant, time, time);
  const changed = await service.prepare(
    { ...base, subscriptionCapabilities: checker },
    signal,
  );
  expect(changed.computeSummary).toBeDefined();
  expect(changed.workspaceContext?.sourceConfigPaths).toContain(added);
  service.releaseSnapshot(changed.snapshotId);
});

it('requires the exact subscription, live binding and a complete, ordered set of project facts', async () => {
  const { configBuffer, service } = await createServiceFixture();
  const signal = new AbortController().signal;
  const base = {
    canPublish: false,
    config: configBuffer,
    force: false,
    profile: false,
    purpose: 'complete' as const,
  };
  await expect(
    service.prepare({ ...base, subscriptionCapabilities: [] }, signal),
  ).rejects.toThrow('subscription');
  await expect(
    service.prepare(
      {
        ...base,
        subscriptionCapabilities: ['graph:check'],
        needGraphExport: { view: 'source' },
      },
      signal,
    ),
  ).rejects.toThrow('subscription');
  const { snapshotId, generation } = await service.prepare(
    { ...base, subscriptionCapabilities: ['graph:check'] },
    signal,
  );
  const context = {
    snapshotId,
    generation,
    configVersion: effectiveConfigVersion(receiveConfig(configBuffer)),
    domain: 'graph' as const,
  };
  await expect(
    service.openFacts({ ...context, domain: 'proof' }, signal),
  ).rejects.toThrow('Unsubscribed');
  await expect(
    service.openFacts({ ...context, generation: generation + 1 }, signal),
  ).rejects.toThrow('snapshot');
  await expect(
    service.openFacts({ ...context, configVersion: 'changed' }, signal),
  ).rejects.toThrow('snapshot');

  const first = await service.openFacts(context, signal);
  expect(first.projects).toHaveLength(1);
  expect(() => service.readFactPage({ ...first, offset: 1 })).toThrow('page');
  await expect(service.validateFacts(first, signal)).rejects.toThrow(
    'Incomplete',
  );
  const { graphFacts, sourceFacts } = service.readFactPage({
    ...first,
    offset: 0,
  });
  const [row] = graphFacts;
  expect(sourceFacts).toHaveLength(0);
  if (!row || !('digest' in row) || !row.digest)
    throw new Error('Missing project digest');
  expect(() => service.readFactPage({ ...first, offset: 0 })).toThrow('page');
  await service.validateFacts(first, signal);
  await expect(service.validateFacts(first, signal)).rejects.toThrow(
    'repeated',
  );
  const known = new Map([[row.projectPath, row.digest]]);
  const warm = await service.openFacts({ ...context, known }, signal);
  expect(warm.matches).toEqual([
    { projectPath: row.projectPath, matchedDigest: row.digest },
  ]);
  expect(warm.metrics).toMatchObject({ collected: 0, reused: 1 });
  expect(warm.projects).toEqual([]);
  await expect(service.validateFacts(first, signal)).rejects.toThrow('active');
  await service.validateFacts(warm, signal);

  known.set(row.projectPath, 'different');
  const changed = await service.openFacts({ ...context, known }, signal);
  expect(changed.projects).toEqual(first.projects);
  expect(changed.matches).toEqual([]);
  service.readFactPage({ ...changed, offset: 0 });
  const validating = service.validateFacts(changed, signal);
  service.releaseSnapshot(snapshotId);
  await expect(validating).rejects.toThrow('active');
  expect(() => service.readFactPage({ ...changed, offset: 0 })).toThrow(
    'active',
  );
  expect(service.status().activeHandles).toBe(0);
});

it('rechecks execution evidence under a closure handle only for its live snapshot and target', async () => {
  const { configBuffer, file, service } = await createServiceFixture();
  const prepare = () =>
    service.prepare(
      {
        canPublish: false,
        config: configBuffer,
        force: false,
        profile: false,
        purpose: 'complete',
        subscriptionCapabilities: ['graph:check'],
      },
      new AbortController().signal,
    );
  const { snapshotId, graph } = await prepare();
  const sourceConfigPath = file('tsconfig.json');
  const configPath = graph?.sourceToDts.get('tsc')?.get(sourceConfigPath);
  if (!configPath || !graph) throw new Error('Missing declaration target.');
  const invocation = { configPath, checkerName: 'tsc' };
  const closure = {
    configs: [sourceConfigPath],
    executedConfigs: [configPath],
    inputs: [file('src', 'index.ts')],
    projects: [{ sourceConfigPath, checkerName: 'tsc' }],
    references: [],
  };
  const first = await service.verifyExecution({
    snapshotId,
    invocation,
    closure,
  });
  expect(first.verified).toBe(true);
  if (!first.closureId) throw new Error('Missing execution closure handle.');
  const reuse = { snapshotId, invocation, closureId: first.closureId };
  expect(first).not.toHaveProperty('refusal');
  expect(first).toMatchObject({ observations: { conflicts: [], missing: [] } });
  const changed = await service.verifyExecution({
    snapshotId,
    invocation,
    closure: { ...closure, inputs: [...closure.inputs, sourceConfigPath] },
  });
  expect(changed.verified).toBe(true);
  expect(changed.closureId).toBeUndefined();
  closure.configs.length = 0;
  await expect(
    service.verifyExecution({ snapshotId, invocation, closure }),
  ).resolves.toMatchObject({ verified: false });
  await expect(service.verifyExecution(reuse)).resolves.toMatchObject({
    verified: true,
  });
  const other = await prepare();
  for (const request of [
    { ...reuse, closure },
    { ...reuse, closureId: 'unknown' },
    { ...reuse, invocation: { ...invocation, args: ['--watch'] } },
    { ...reuse, snapshotId: other.snapshotId },
  ]) {
    await expect(service.verifyExecution(request)).resolves.toMatchObject({
      verified: false,
    });
  }
  service.releaseSnapshot(other.snapshotId);

  const files = graph.generatedFiles as Map<string, string>;
  const original = files.get(configPath)!;
  files.set(configPath, `${original} `);
  await expect(service.verifyExecution(reuse)).resolves.toMatchObject({
    verified: false,
  });
  files.set(configPath, original);
  await expect(service.verifyExecution(reuse)).resolves.toMatchObject({
    verified: true,
  });
  const pending = service.verifyExecution(reuse);
  service.releaseSnapshot(snapshotId);
  await expect(pending).resolves.toMatchObject({ verified: false });
  await expect(service.verifyExecution(reuse)).resolves.toMatchObject({
    verified: false,
  });
});

it('uses a selected input list only to reconstruct a fresh execution proof', async () => {
  const { configBuffer, file, service } = await createServiceFixture();
  const paths = Array.from({ length: 256 }, (_, index) =>
    file('src', `input-${index}.ts`),
  );
  for (const entry of paths) writeFileSync(entry, 'export {};\n');
  paths.push(file('src', 'index.ts'));
  const prepare = () =>
    service.prepare(
      {
        config: configBuffer,
        canPublish: false,
        force: false,
        profile: false,
        purpose: 'complete',
        subscriptionCapabilities: ['graph:check'],
      },
      new AbortController().signal,
    );
  const { snapshotId, graph } = await prepare();
  const sourceConfigPath = file('tsconfig.json');
  const configPath = graph?.sourceToDts.get('tsc')?.get(sourceConfigPath);
  if (!configPath || !graph) throw new Error('Missing declaration target.');
  const invocation = { configPath, checkerName: 'tsc' };
  const evidence = {
    projects: [{ sourceConfigPath, checkerName: 'tsc' }],
    references: [],
  };
  const selection = {
    mode: 'scope' as const,
    snapshotId,
    configs: [sourceConfigPath],
    executedConfigs: [configPath],
    paths,
  };
  const [scope] = await service.validateInputs(selection);
  if (!scope?.ok || !scope.scopeId)
    throw new Error(scope?.errorMessage ?? 'Missing selected input scope.');
  const request = { snapshotId, invocation, evidence, scopeId: scope.scopeId };
  const first = await service.verifyExecution(request);
  expect(first.verified).toBe(true);
  expect(first.closureId).toBeDefined();
  const closure = {
    ...evidence,
    configs: selection.configs,
    executedConfigs: selection.executedConfigs,
    inputs: paths,
  };
  const full = await service.verifyExecution({
    snapshotId,
    invocation,
    closure,
  });
  expect(full).toEqual({
    verified: first.verified,
    observations: first.observations,
  });
  const { snapshotId: other } = await prepare();
  const [excepted] = await service.validateInputs({ ...selection, except: [] });
  if (!excepted?.scopeId)
    throw new Error('Missing validation scope with exceptions.');
  for (const input of [
    { ...request, scopeId: 'unknown' },
    { ...request, scopeId: excepted.scopeId },
    { ...request, snapshotId: other },
    { ...request, invocation: { ...invocation, configPath: sourceConfigPath } },
    { ...request, closure },
    { ...request, closureId: first.closureId! },
  ]) {
    expect((await service.verifyExecution(input)).verified).toBe(false);
  }
  service.releaseSnapshot(other);
  const files = graph.generatedFiles as Map<string, string>;
  const original = files.get(configPath)!;
  files.set(configPath, `${original} `);
  expect((await service.verifyExecution(request)).verified).toBe(false);
  files.set(configPath, original);
  const pending = service.verifyExecution(request);
  service.releaseSnapshot(snapshotId);
  expect((await pending).verified).toBe(false);
  expect((await service.verifyExecution(request)).verified).toBe(false);
});

it('revalidates a selected scope and keeps plan failures local to their bindings', async () => {
  const { configBuffer, file, service } = await createServiceFixture();
  const source = file('src', 'index.ts');
  const time = 1_700_000_000;
  utimesSync(source, time, time);
  const signal = new AbortController().signal;
  const prepare = () =>
    service.prepare(
      {
        canPublish: false,
        config: configBuffer,
        force: false,
        profile: false,
        purpose: 'complete',
        subscriptionCapabilities: ['graph:check', 'source:check'],
      },
      signal,
    );
  const { snapshotId, generation } = await prepare();
  const selection = {
    mode: 'scope' as const,
    snapshotId,
    configs: [file('tsconfig.json')],
    executedConfigs: [],
    paths: [source],
  };
  const [initial, invalid, second] = await service.validateInputs(selection, [
    { ...selection, configs: [file('missing.json')] },
    { ...selection, paths: [] },
  ]);
  if (!initial?.ok || !initial.scopeId || !second?.ok || !second.scopeId)
    throw new Error('Missing execution selection.');
  expect(invalid).toMatchObject({ ok: false });
  expect(second.scopeId).not.toBe(initial.scopeId);
  expect(second.paths).toContain(source);
  const selected = {
    mode: 'selected' as const,
    snapshotId,
    scopeId: initial.scopeId,
  };
  expect(initial.paths).not.toContain(source);
  const otherScope = { ...selected, scopeId: second.scopeId };
  const peers: (typeof selected)[] = [];
  const dispatched = service.validateInputs(selected, peers);
  peers.push(otherScope);
  await expect(dispatched).resolves.toMatchObject([
    { ok: true, scopeId: initial.scopeId },
  ]);
  await expect(
    service.validateInputs(selected, [
      { ...selected, scopeId: 'expired' },
      otherScope,
    ]),
  ).resolves.toMatchObject([
    { ok: true, scopeId: initial.scopeId, paths: [] },
    { ok: false },
    { ok: true, scopeId: second.scopeId, paths: [] },
  ]);
  const context = {
    snapshotId,
    generation,
    configVersion: effectiveConfigVersion(receiveConfig(configBuffer)),
  };
  const graph = await service.openFacts(
    { ...context, domain: 'graph' },
    signal,
  );
  const sourceFacts = await service.openFacts(
    { ...context, domain: 'source' },
    signal,
  );
  for (const facts of [graph, sourceFacts]) {
    expect(facts).not.toHaveProperty('mode');
    expect(facts).not.toHaveProperty('verdict');
    expect(facts).not.toHaveProperty('proof');
    expect(facts).not.toHaveProperty('revision');
  }
  const request = { mode: 'governance' as const, snapshotId, facts: graph };
  const sourceRequest = { ...request, facts: sourceFacts };
  await expect(
    service.validateInputs(request, [
      { ...request, facts: { ...sourceFacts, factId: 'expired' } },
      sourceRequest,
    ]),
  ).resolves.toMatchObject([{ ok: true }, { ok: false }, { ok: true }]);
  await expect(
    service.validateInputs({ ...request, except: [source] }, [sourceRequest]),
  ).rejects.toThrow('Only strict');
  const other = await prepare();
  for (const peer of [
    { ...selection, snapshotId: other.snapshotId },
    { ...selected, except: [source] },
    { mode: 'graph' as const, snapshotId },
    request,
  ]) {
    await expect(service.validateInputs(selected, [peer])).rejects.toThrow(
      'Only strict',
    );
  }
  await expect(
    service.validateInputs({ ...selected, snapshotId: other.snapshotId }),
  ).resolves.toMatchObject([{ ok: false }]);
  const pending = service.validateInputs({
    ...selection,
    snapshotId: other.snapshotId,
  });
  service.releaseSnapshot(other.snapshotId);
  await expect(pending).resolves.toMatchObject([{ ok: false }]);

  writeFileSync(source, 'export const value: number = 2;\n');
  utimesSync(source, time, time);
  await expect(
    service.validateInputs({ ...selected, except: [source] }),
  ).resolves.toMatchObject([{ ok: true }]);
  await expect(
    service.validateInputs(selected, [otherScope]),
  ).resolves.toMatchObject([
    { ok: false, driftPath: source },
    { ok: false, driftPath: source },
  ]);
  await expect(
    service.validateInputs(request, [sourceRequest]),
  ).resolves.toMatchObject([
    { ok: false, driftPath: source },
    { ok: false, driftPath: source },
  ]);
  service.releaseSnapshot(snapshotId);
  await expect(service.validateInputs(selected)).resolves.toMatchObject([
    { ok: false },
  ]);
});

it('shares overlapping publication reads and retains only the latest page', async () => {
  const first = Promise.withResolvers<void>();
  const requests: string[][] = [];
  const pages = [
    ['a', 'b'],
    ['c', 'd'],
  ];
  const load = publicationReader('snapshot', pages, async ({ digests }) => {
    requests.push([...digests]);
    if (digests[0] === 'a') await first.promise;
    return digests.map((key) => Buffer.from(key));
  });
  const a = load('a', 1);
  const c = load('c', 1);
  const b = load('b', 1);
  await expect(c).resolves.toEqual(Buffer.from('c'));
  first.resolve();
  await expect(a).resolves.toEqual(Buffer.from('a'));
  await expect(b).resolves.toEqual(Buffer.from('b'));
  await expect(load('d', 1)).resolves.toEqual(Buffer.from('d'));
  expect(requests).toEqual(pages);
  await expect(load('a', 1)).resolves.toEqual(Buffer.from('a'));
  expect(requests).toEqual([...pages, pages[0]]);
});

it('rejects every waiter on a failed publication page and allows a retry', async () => {
  const failure = new Error('Page unavailable');
  const read = vi
    .fn()
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce([Buffer.from('a')])
    .mockResolvedValue([Buffer.from('a'), Buffer.from('b')]);
  const load = publicationReader('snapshot', [['a', 'b']], read);
  expect(await Promise.allSettled([load('a', 1), load('b', 1)])).toEqual([
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
  ]);
  await expect(load('a', 1)).rejects.toThrow('Incomplete daemon publication');
  await expect(load('b', 1)).resolves.toEqual(Buffer.from('b'));
  expect(read).toHaveBeenCalledTimes(3);
});

it('pages large publications under the current lease and rejects truncated or corrupt bytes', async () => {
  process.env.LIMINA_DAEMON_PREWARM = 'false';
  const { configBuffer, file, root, service, session } =
    await createServiceFixture();
  const namespace = createLiminaArtifactNamespace({
    generation: 1,
    rootDir: root,
  });
  const prepare = () =>
    service.prepare(
      {
        canPublish: true,
        config: configBuffer,
        force: false,
        profile: false,
        purpose: 'complete',
        subscriptionCapabilities: ['graph:check'],
      },
      new AbortController().signal,
    );
  const initial = await prepare();
  const previous = await publishDetachedAnalysisCache({
    assertCurrent: () => {},
    namespace,
    publication: initial.cachePublication!,
  });
  expect(previous.published).toBe(true);
  service.releaseSnapshot(initial.snapshotId);
  const cache = file('.limina', 'cache', 'analysis-v2');
  const index = path.join(cache, readdirSync(cache)[0]!, 'index.liminainfo');
  const original = readFileSync(index);
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 11;\n');
  session.recordChange(file('src', 'index.ts'));
  const { cachePublication, snapshotId } = await prepare();
  if (cachePublication?.kind !== 'write')
    throw new Error('Expected new blocks');
  const extra = Buffer.alloc(5 * 1024 * 1024, 12);
  const staged = {
    ...cachePublication,
    blocks: new Map(cachePublication.blocks).set('large', extra),
  };
  const publication = publicationForTransfer(staged)!;
  if (publication.kind !== 'write' || !publication.deferred)
    throw new Error('Expected deferred blocks');
  expect(publication.blocks.size).toBe(0);
  const loadLarge = publicationReader(
    snapshotId,
    [['large']],
    async (request) => publicationChunk(staged, request),
  );
  const data = await loadLarge('large', extra.length);
  expect(extra.equals(data)).toBe(true);
  const truncated = publicationReader(
    snapshotId,
    [['large']],
    async (request) =>
      publicationChunk(staged, request).map((chunk) => chunk.subarray(1)),
  );
  await expect(truncated('large', extra.length)).rejects.toThrow('length');
  const load = publicationReader(
    snapshotId,
    publication.deferred,
    async (request) => service.readPublication(request),
  );
  const publish = (readBlock: typeof load) =>
    publishDetachedAnalysisCache({
      assertCurrent: () => {},
      namespace,
      publication,
      readBlock,
    });
  await expect(
    publish(async (digest, size) => {
      const block = Buffer.from(await load(digest, size));
      block[0] = block[0]! ^ 1;
      return block;
    }),
  ).rejects.toThrow('Invalid prepared analysis block');
  expect(readFileSync(index).equals(original)).toBe(true);
  expect((await publish(load)).published).toBe(true);
  expect(readFileSync(index).equals(original)).toBe(false);
  service.releaseSnapshot(snapshotId);
  const digest = cachePublication.blocks.keys().next().value!;
  expect(() =>
    service.readPublication({ snapshotId, digests: [digest], offset: 0 }),
  ).toThrow('Unavailable');
});

function sumMetric(
  metrics: readonly { key: string; value: number }[] | undefined,
  key: string,
): number {
  return (
    metrics
      ?.filter((entry) => entry.key === key)
      .reduce((total, entry) => total + entry.value, 0) ?? 0
  );
}

it('caches prewarmed complete snapshots and derived graphs without skipping publishable prepares', async () => {
  delete process.env.LIMINA_DAEMON_PREWARM;
  process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '30';
  const { configBuffer, configHash, file, root, service, session } =
    await createServiceFixture({ chain: true });
  expect(configHash.startsWith('unqualified:')).toBe(false);
  const recordChange = session.recordChange.bind(session);
  vi.spyOn(session, 'recordChange').mockImplementation(() => {});
  const signal = new AbortController().signal;
  const fullCapabilities = [
    'checker:build',
    'graph:check',
    'proof:check',
    'source:check',
  ] as const;

  await service.bindWorkspace(
    { config: configBuffer, configHash, rootDir: endpoint(root).root },
    signal,
  );
  const initial = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: false,
      purpose: 'complete',
      subscriptionCapabilities: [...fullCapabilities],
    },
    signal,
  );
  service.releaseSnapshot(initial.snapshotId);

  service.admitCommand(vi.fn());
  const firstGraph = await service.requestGovernanceTask(
    { ...graphRule('firstGraph'), profile: true },
    signal,
  );
  expect(firstGraph.kind).toBe('execute');
  expect(
    sumMetric(firstGraph.telemetry?.metrics, 'daemon.prepare.reused'),
  ).toBe(1);
  expect(
    service.reportGovernanceTask(graphSuccess('firstGraph', firstGraph)),
  ).toBe(true);
  expect(service.beginFinish()).toBe(true);
  service.endCommand(true);

  writeFileSync(
    file('packages', 'c', 'src', 'local.ts'),
    'export const value: number = 2;\n',
  );
  recordChange(file('packages', 'c', 'src', 'local.ts'));
  await waitForIdle(service);
  expect(service.status()).toMatchObject({
    activeHandles: 0,
    prewarm: { active: false, completed: 1 },
  });
  expect(existsSync(file('.limina', 'manifest.json'))).toBe(false);
  expect(existsSync(file('.limina', 'cache', 'analysis-v2'))).toBe(false);

  const skippedGraph = await service.requestGovernanceTask(
    { ...graphRule('skippedGraph'), profile: true },
    signal,
  );
  expect(skippedGraph).toMatchObject({
    dataVersion: firstGraph.dataVersion,
    versions: firstGraph.versions,
    kind: 'skip',
  });

  const owners = await service.readGovernanceData(
    { kind: 'region-file-owners', checkId: 'owners', profile: true },
    signal,
  );
  expect(owners.payload).toHaveProperty('ownersByFile');
  expect(owners.telemetry).toBeUndefined();

  const proof = await service.requestGovernanceTask(
    { ...coverageRule('proof'), profile: true },
    signal,
  );
  expect(proof.kind).toBe('execute');
  expect(sumMetric(proof.telemetry?.metrics, 'daemon.prepare.reused')).toBe(0);

  const prepare = (canPublish: boolean) =>
    service.prepare(
      {
        canPublish,
        config: configBuffer,
        force: false,
        profile: true,
        purpose: 'complete',
        subscriptionCapabilities: fullCapabilities,
      },
      signal,
    );
  const readOnlyWarm = await prepare(false);
  expect(
    sumMetric(readOnlyWarm.telemetry?.metrics, 'daemon.prepare.reused'),
  ).toBe(1);
  expect(readOnlyWarm.cachePublication).toBeUndefined();

  const publishable = await prepare(true);
  expect(
    sumMetric(publishable.telemetry?.metrics, 'daemon.prepare.reused'),
  ).toBe(1);
  expect(publishable.generation).toBe(readOnlyWarm.generation);
  expect(publishable.snapshotId).not.toBe(readOnlyWarm.snapshotId);
  expect(publishable.graph).toStrictEqual(readOnlyWarm.graph);
  const publication = publishable.cachePublication;
  if (publication?.kind !== 'write')
    throw new Error('Expected a staged write.');
  const digest =
    publication.deferred?.[0]?.[0] ?? publication.blocks.keys().next().value!;
  const readBlock = (snapshotId: string) =>
    service.readPublication({ snapshotId, digests: [digest], offset: 0 });
  expect(() => readBlock(readOnlyWarm.snapshotId)).toThrow('Unavailable');
  service.releaseSnapshot(readOnlyWarm.snapshotId);
  expect(readBlock(publishable.snapshotId)[0]?.byteLength).toBeGreaterThan(0);
  // The writer stages the committed candidate directly. No second graph pass.
  expect(
    sumMetric(publishable.telemetry?.metrics, 'daemon.locked-projects.reused'),
  ).toBe(0);
  expect(service.status().prewarm.completed).toBe(1);
  expect(
    sumMetric(publishable.telemetry?.metrics, 'graph.locked-projects.pending'),
  ).toBe(0);
  service.releaseSnapshot(publishable.snapshotId);
  expect(() => readBlock(publishable.snapshotId)).toThrow('Unavailable');

  writeFileSync(
    file('packages', 'a', 'src', 'index.ts'),
    'export const value: number = 1;\n',
  );
  recordChange(file('packages', 'a', 'src', 'index.ts'));
  await waitForIdle(service);
  expect(service.status().prewarm).toMatchObject({
    active: false,
    completed: 2,
  });

  const changedGraph = await service.requestGovernanceTask(
    graphRule('changedGraph'),
    signal,
  );
  expect(changedGraph.kind).toBe('execute');
  expect(changedGraph.dataVersion).not.toBe(firstGraph.dataVersion);
  expect(service.status().activeHandles).toBe(0);
});

it('isolates resident owners and locked-project slots across full prepare and standalone graph checks', async () => {
  process.env.LIMINA_DAEMON_PREWARM = 'false';
  const { configBuffer, configHash, file, root, service, session } =
    await createServiceFixture({ chain: true });
  // Deliver file notifications synchronously so late OS fs.watch duplicates do
  // not bump generation mid-request and discard a freshly committed owner row.
  const recordChange = session.recordChange.bind(session);
  vi.spyOn(session, 'recordChange').mockImplementation(() => {});
  const signal = new AbortController().signal;
  const fullCapabilities = [
    'checker:build',
    'graph:check',
    'proof:check',
    'source:check',
  ] as const;

  await service.bindWorkspace(
    { config: configBuffer, configHash, rootDir: endpoint(root).root },
    signal,
  );
  const initial = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: false,
      purpose: 'complete',
      subscriptionCapabilities: [...fullCapabilities],
    },
    signal,
  );
  service.releaseSnapshot(initial.snapshotId);

  writeFileSync(
    file('packages', 'c', 'src', 'local.ts'),
    'export const value: number = 2;\n',
  );
  recordChange(file('packages', 'c', 'src', 'local.ts'));

  // Inspect the paths inside an admitted command. No additional foreground
  // parsing should race an execution that already has a stable boundary.
  service.admitCommand(vi.fn());
  const standaloneGraph = await service.requestGovernanceTask(
    { ...graphRule('standaloneGraph'), profile: true },
    signal,
  );
  expect(standaloneGraph.kind).toBe('execute');
  expect(
    sumMetric(
      standaloneGraph.telemetry?.metrics,
      'daemon.locked-projects.reused',
    ),
  ).toBe(2);
  expect(
    sumMetric(
      standaloneGraph.telemetry?.metrics,
      'graph.locked-projects.pending',
    ),
  ).toBe(1);

  const fullAfterGraph = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: true,
      purpose: 'complete',
      subscriptionCapabilities: [...fullCapabilities],
    },
    signal,
  );
  expect(
    sumMetric(
      fullAfterGraph.telemetry?.metrics,
      'daemon.locked-projects.reused',
    ),
  ).toBe(3);
  expect(
    sumMetric(
      fullAfterGraph.telemetry?.metrics,
      'graph.locked-projects.pending',
    ),
  ).toBe(0);
  service.releaseSnapshot(fullAfterGraph.snapshotId);

  // Proof-only subscriptions omit runtime-only facts and stay in a separate slot.
  const proofOnly = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: true,
      purpose: 'complete',
      subscriptionCapabilities: ['proof:check'],
    },
    signal,
  );
  expect(
    sumMetric(proofOnly.telemetry?.metrics, 'daemon.locked-projects.reused'),
  ).toBe(0);
  expect(
    sumMetric(proofOnly.telemetry?.metrics, 'graph.locked-projects.pending'),
  ).toBe(3);
  service.releaseSnapshot(proofOnly.snapshotId);

  // Body-only edits take the derived-graph fast path without re-running full
  // graph preparation, while a declaration-changing edit still reuses
  // `graph:prepare`'s un-evicted locked-project rows across `proof:check`.
  service.endCommand(false);
  writeFileSync(
    file('packages', 'c', 'src', 'local.ts'),
    'export const value: number = 3;\n',
  );
  recordChange(file('packages', 'c', 'src', 'local.ts'));
  service.admitCommand(vi.fn());
  const fastStandalone = await service.requestGovernanceTask(
    { ...graphRule('fastStandalone'), profile: true },
    signal,
  );
  expect(
    sumMetric(
      fastStandalone.telemetry?.metrics,
      'daemon.derived-graph.fast-path',
    ),
  ).toBe(1);

  service.endCommand(false);
  writeFileSync(
    file('packages', 'c', 'src', 'local.ts'),
    'export const value: number = 3;\nexport const extra: number = 4;\n',
  );
  recordChange(file('packages', 'c', 'src', 'local.ts'));
  service.admitCommand(vi.fn());
  const standaloneAgain = await service.requestGovernanceTask(
    { ...graphRule('standaloneAgain'), profile: true },
    signal,
  );
  expect(
    sumMetric(
      standaloneAgain.telemetry?.metrics,
      'daemon.locked-projects.reused',
    ),
  ).toBe(2);
  expect(
    sumMetric(
      standaloneAgain.telemetry?.metrics,
      'graph.locked-projects.pending',
    ),
  ).toBe(1);
});

it('arms idle prewarm from standalone governance checks without narrowing an existing binding', async () => {
  delete process.env.LIMINA_DAEMON_PREWARM;
  process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '30';
  const { configBuffer, configHash, file, root, service, session } =
    await createServiceFixture({ chain: true });
  const recordChange = session.recordChange.bind(session);
  vi.spyOn(session, 'recordChange').mockImplementation(() => {});
  const signal = new AbortController().signal;

  await service.bindWorkspace(
    { config: configBuffer, configHash, rootDir: endpoint(root).root },
    signal,
  );
  await service.requestGovernanceTask(
    { ...graphRule('query-9'), cache: false },
    signal,
  );
  expect(service.status().prewarm.bound).toBe(false);

  writeFileSync(
    file('packages', 'c', 'src', 'local.ts'),
    'export const value: number = 10;\n',
  );
  recordChange(file('packages', 'c', 'src', 'local.ts'));
  service.admitCommand(vi.fn());
  const first = await service.requestGovernanceTask(graphRule('first'), signal);
  expect(first.kind).toBe('execute');
  expect(service.reportGovernanceTask(graphSuccess('first', first))).toBe(true);
  expect(service.beginFinish()).toBe(true);
  service.endCommand(true);
  expect(service.status().prewarm.bound).toBe(true);

  writeFileSync(
    file('packages', 'c', 'src', 'local.ts'),
    'export const value: number = 2;\n',
  );
  recordChange(file('packages', 'c', 'src', 'local.ts'));
  await waitForIdle(service);
  expect(service.status().prewarm).toMatchObject({
    active: false,
    completed: 1,
  });
  expect(
    await service.requestGovernanceTask(
      { ...graphRule('query-11'), profile: true },
      signal,
    ),
  ).toMatchObject({
    dataVersion: first.dataVersion,
    versions: first.versions,
    kind: 'skip',
  });

  // A wider foreground prepare binding must not be narrowed by a standalone check.
  const fullCapabilities = [
    'checker:build',
    'graph:check',
    'proof:check',
    'source:check',
  ] as const;
  const prepared = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: false,
      purpose: 'complete',
      subscriptionCapabilities: [...fullCapabilities],
    },
    signal,
  );
  service.releaseSnapshot(prepared.snapshotId);

  service.setActiveClients(1);
  writeFileSync(
    file('packages', 'c', 'src', 'local.ts'),
    'export const value: number = 3;\n',
  );
  recordChange(file('packages', 'c', 'src', 'local.ts'));
  await service.requestGovernanceTask(graphRule('query-12'), signal);

  expect(service.status().prewarm.completed).toBe(2);
  service.setActiveClients(0);
  writeFileSync(
    file('packages', 'c', 'src', 'local.ts'),
    'export const value: number = 4;\n',
  );
  recordChange(file('packages', 'c', 'src', 'local.ts'));
  await waitForIdle(service);
  expect(service.status().prewarm.completed).toBe(3);

  const reusedFull = await service.prepare(
    {
      canPublish: false,
      config: configBuffer,
      force: false,
      profile: true,
      purpose: 'complete',
      subscriptionCapabilities: [...fullCapabilities],
    },
    signal,
  );
  expect(
    sumMetric(reusedFull.telemetry?.metrics, 'daemon.prepare.reused'),
  ).toBe(1);
  service.releaseSnapshot(reusedFull.snapshotId);

  // captureStamps reuses matching directory entry digests and updates on additions.
  const sourceDirectory = file('packages', 'c', 'src');
  const firstStamps = captureStamps([sourceDirectory]);
  expect(
    captureStamps([sourceDirectory], firstStamps).get(sourceDirectory),
  ).toBe(firstStamps.get(sourceDirectory));
  writeFileSync(file('packages', 'c', 'src', 'extra.ts'), 'export {};\n');
  expect(
    captureStamps([sourceDirectory], firstStamps).get(sourceDirectory),
  ).not.toBe(firstStamps.get(sourceDirectory));
});

it('pauses idle prewarm while a command is admitted and suspends an active batch before foreground reads', async () => {
  delete process.env.LIMINA_DAEMON_PREWARM;
  process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '20';
  const { configBuffer, configHash, file, root, service, session } =
    await createServiceFixture({ chain: true });
  const recordChange = session.recordChange.bind(session);
  vi.spyOn(session, 'recordChange').mockImplementation(() => {});
  const signal = new AbortController().signal;

  await service.bindWorkspace(
    {
      analysis: {
        force: false,
        profile: false,
        subscriptionCapabilities: ['graph:check'],
      },
      config: configBuffer,
      configHash,
      rootDir: endpoint(root).root,
    },
    signal,
  );
  expect(service.status().prewarm.bound).toBe(true);

  // Trigger a scheduled idle prewarm, then admit a command before it fires.
  writeFileSync(
    file('packages', 'c', 'src', 'local.ts'),
    'export const value: number = 10;\n',
  );
  recordChange(file('packages', 'c', 'src', 'local.ts'));
  expect(service.status().prewarm.scheduled).toBe(true);
  service.admitCommand(vi.fn());
  expect(service.status().prewarm.scheduled).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(service.status().prewarm.active).toBe(false);
  expect(service.status().prewarm.scheduled).toBe(false);
  service.endCommand(false);

  // Let idle prewarm actually start, then admit a command while it is active.
  const started = Promise.withResolvers<void>();
  const originalBeginBatch = session.beginBatch.bind(session);
  const beginSpy = vi
    .spyOn(session, 'beginBatch')
    .mockImplementation((shouldRefresh) => {
      started.resolve();
      return originalBeginBatch(shouldRefresh);
    });
  // The idle scheduler deliberately unrefs its timer. Keep this unit test
  // alive until the start signal, and fail explicitly if it never arrives.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      started.promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Idle prewarm did not start.')),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    beginSpy.mockRestore();
  }
  expect(service.status().prewarm.active).toBe(true);

  service.admitCommand(vi.fn());
  const reply = await service.requestGovernanceTask(
    graphRule('after-suspended-prewarm'),
    signal,
  );
  expect(reply.kind).toBe('execute');
  expect(service.status().prewarm.active).toBe(false);
  service.endCommand(false);
});
