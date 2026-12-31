import { missingCallerEnvironment } from '#utils/request-signal';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IncrementalTrace } from '../application/analysis/incremental-trace';
import { effectiveConfigVersion } from '../config/analysis-version';
import { receiveConfig } from '../config/transfer';
import { CoreFactSession } from '../core/facts/session';
import { DaemonComputeService } from '../daemon/compute-service';
import type { DaemonProfileMetricEntry } from '../daemon/compute-snapshot';
import { endpoint } from '../daemon/endpoint';
import type {
  DerivedReferenceGraphData,
  PrepareRequest,
} from '../daemon/protocol';
import { WorkspaceSession } from '../daemon/session';
import { SnapshotFacts } from '../daemon/snapshot-facts';
import {
  coverageRule,
  graphRule,
  graphSuccess,
} from './helpers/daemon-governance';
import {
  createFixturePathResolver,
  toPortableRelativePath,
} from './helpers/path';

const roots: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.LIMINA_DAEMON_PREWARM;
  delete process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS;
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function sumMetric(
  metrics: readonly DaemonProfileMetricEntry[] | undefined,
  key: string,
): number {
  return (metrics ?? [])
    .filter((entry) => entry.key === key)
    .reduce((total, entry) => total + entry.value, 0);
}

async function waitForIdle(service: DaemonComputeService): Promise<void> {
  let state = service.status().prewarm;
  while (state.active || state.scheduled) {
    await delay(10);
    state = service.status().prewarm;
  }
}

async function createFastPathFixture(
  options: { readonly multiOwner?: boolean } = {},
) {
  const temporaryDirectory = mkdtempSync(
    path.join(tmpdir(), 'limina-fast-path-'),
  );
  const root = realpathSync.native(temporaryDirectory);
  const file = createFixturePathResolver(root);
  roots.push(root);

  mkdirSync(file('node_modules', '@fastpath'), { recursive: true });
  const typeScriptManifest = createRequire(import.meta.url).resolve(
    'typescript/package.json',
  );
  symlinkSync(
    path.dirname(typeScriptManifest),
    file('node_modules', 'typescript'),
    'junction',
  );
  writeFileSync(
    file('package-lock.json'),
    '{"lockfileVersion":3,"packages":{"":{}}}',
  );
  writeFileSync(
    file('package.json'),
    JSON.stringify({
      name: 'fastpath-workspace',
      private: true,
      type: 'module',
      workspaces: ['packages/*'],
      packageManager: 'npm@11.6.1',
    }),
  );

  for (const name of ['a', 'b'] as const) {
    mkdirSync(file('packages', name, 'src'), { recursive: true });
    writeFileSync(
      file('packages', name, 'package.json'),
      JSON.stringify({
        name: `@fastpath/${name}`,
        private: true,
        type: 'module',
        exports: { '.': './src/index.ts' },
        dependencies: name === 'a' ? { '@fastpath/b': '*' } : {},
      }),
    );
    symlinkSync(
      file('packages', name),
      file('node_modules', '@fastpath', name),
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
  }

  writeFileSync(
    file('packages', 'b', 'src', 'index.ts'),
    'export const marker: number = 1;\n',
  );
  writeFileSync(
    file('packages', 'a', 'src', 'index.ts'),
    [
      "export { compute, touch, value } from './local.js';",
      "export type { MarkerType } from './elision.js';",
      '',
    ].join('\n'),
  );
  writeFileSync(
    file('packages', 'a', 'src', 'local.ts'),
    [
      'export const value: number = 1;',
      'export function compute() {',
      '  return 1;',
      '}',
      'export function touch(): void {}',
      '',
    ].join('\n'),
  );
  writeFileSync(
    file('packages', 'a', 'src', 'elision.ts'),
    [
      "import { marker } from '@fastpath/b';",
      'export type MarkerType = typeof marker;',
      'export function useMarker(): void {}',
      '',
    ].join('\n'),
  );
  writeFileSync(
    file('packages', 'a', 'src', 'ambient.d.ts'),
    'export declare const ambientFlag: number;\n',
  );

  if (options.multiOwner) {
    writeFileSync(
      file('packages', 'a', 'src', 'shared.ts'),
      'export const sharedValue: number = 1;\n',
    );
    writeFileSync(
      file('packages', 'a', 'tsconfig.json'),
      JSON.stringify({
        files: [],
        references: [
          { path: './tsconfig.lib.json' },
          { path: './tsconfig.test.json' },
        ],
      }),
    );
    writeFileSync(
      file('packages', 'a', 'tsconfig.lib.json'),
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
      file('packages', 'a', 'tsconfig.test.json'),
      JSON.stringify({
        compilerOptions: {
          types: [],
          lib: ['es5'],
          module: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/shared.ts'],
      }),
    );
  }

  writeFileSync(file('limina.config.mjs'), 'export default () => ({});\n');

  let service: DaemonComputeService | undefined;
  const session = new WorkspaceSession((changed) => {
    service?.onWorkspaceInvalidated(changed);
  });
  const recordChange = session.recordChange.bind(session);
  vi.spyOn(session, 'recordChange').mockImplementation(() => {});
  service = new DaemonComputeService({
    root: endpoint(root).root,
    session,
  });
  cleanups.push(() => {
    service?.close();
    session.close();
  });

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
  const parsed = JSON.parse(stdout) as { configHash: string; payload: string };
  const configBuffer = Buffer.from(parsed.payload, 'base64');
  const signal = new AbortController().signal;
  await service.bindWorkspace(
    {
      config: configBuffer,
      configHash: parsed.configHash,
      rootDir: endpoint(root).root,
    },
    signal,
  );
  return {
    configBuffer,
    configHash: parsed.configHash,
    file,
    recordChange,
    root,
    service,
    session,
    signal,
  };
}

// Exercise the standalone projection of a running command. Queued batch
// work is covered separately and cannot be satisfied by this projection.
async function readStandaloneGraph(
  service: DaemonComputeService,
  signal: AbortSignal,
  id: string,
) {
  service.admitCommand(vi.fn());
  try {
    return await service.requestGovernanceTask(
      { ...graphRule(id), profile: true },
      signal,
    );
  } finally {
    service.endCommand(false);
  }
}

describe('derived-graph fast path and P0 prewarm', () => {
  it('loads runtime dependencies only for projects with unresolved graph inputs', async () => {
    const { file, recordChange, service, signal } =
      await createFastPathFixture();
    const runtime = vi.spyOn(
      CoreFactSession.prototype,
      'prepareRuntimeProjectDependencies',
    );
    const requiresProjectCheck = async (id: string) => {
      const reply = await readStandaloneGraph(service, signal, id);
      if (reply.kind !== 'execute' || !reply.payload)
        throw new Error('Expected a fresh graph projection.');
      return (reply.payload as DerivedReferenceGraphData).requiresProjectCheck;
    };

    expect(await requiresProjectCheck('covered')).toBe(false);
    expect(runtime).not.toHaveBeenCalled();
    const source = file('packages', 'a', 'src', 'index.ts');
    const original = readFileSync(source, 'utf8');
    writeFileSync(source, `${original}export * from '@fastpath/b/missing';\n`);
    recordChange(source);
    expect(await requiresProjectCheck('missing')).toBe(true);
    expect(
      new Set(
        runtime.mock.calls.map(([request]) => request.context.configPath),
      ),
    ).toEqual(new Set([file('packages', 'a', 'tsconfig.json')]));
    runtime.mockClear();
    writeFileSync(source, original);
    recordChange(source);
    expect(await requiresProjectCheck('repaired')).toBe(false);
    expect(runtime).not.toHaveBeenCalled();
  });

  async function createRuntimeGraphFixture() {
    process.env.LIMINA_DAEMON_PREWARM = 'true';
    process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '0';
    const fixture = await createFastPathFixture();
    const { file, recordChange, root, service, signal } = fixture;
    const source = file('packages', 'b', 'src', 'index.ts');
    const external = "export * from 'unresolved-external';\n";
    writeFileSync(
      file('packages', 'a', 'src', 'elision.ts'),
      'export type MarkerType = number;\n',
    );
    writeFileSync(source, external);
    writeFileSync(
      file('packages', 'b', 'src', 'globals.d.ts'),
      'declare const require: { resolve(specifier: string): string };\n',
    );

    const trace = new IncrementalTrace(randomUUID(), root);
    fixture.session.changes.trace = trace;
    const bind = (
      subscriptionCapabilities: PrepareRequest['subscriptionCapabilities'] = [
        'graph:check',
      ],
    ) =>
      service.bindWorkspace(
        {
          config: fixture.configBuffer,
          configHash: fixture.configHash,
          rootDir: root,
          analysis: { force: false, profile: false, subscriptionCapabilities },
        },
        signal,
      );
    const graph = async (id: string, requiresProjectCheck: boolean) => {
      await waitForIdle(service);
      const { events, omitted } = trace.drain();
      expect(omitted).toBe(0);
      const reply = await service.requestGovernanceTask(graphRule(id), signal);
      expect(reply).toMatchObject({
        kind: 'execute',
        payload: { requiresProjectCheck },
      });
      const projects = new Map<string, string>();
      const collected: string[] = [];
      for (const { event } of events) {
        if (event.kind === 'project-result')
          projects.set(event.config, event.action);
        if (event.kind === 'runtime-collection' && !event.hit)
          collected.push(event.config);
      }
      const batches = events.flatMap(({ event }) =>
        event.kind === 'batch-start' ? [event] : [],
      );
      return { projects, collected, batches };
    };

    const project = (name: string) =>
      toPortableRelativePath(root, file('packages', name, 'tsconfig.json'));
    return { bind, external, file, graph, project, recordChange, source };
  }

  it('reuses only covered runtime checks across empty complete batches with the same subscriptions', async () => {
    const { bind, external, file, graph, project, source } =
      await createRuntimeGraphFixture();
    writeFileSync(file('packages', 'a', 'src', 'index.ts'), external);
    writeFileSync(
      source,
      `${external}export const marker = require.resolve('./helper.js');\n`,
    );
    const both = new Set([project('a'), project('b')]);
    await bind();
    expect(new Set((await graph('cold', false)).collected)).toEqual(both);

    // A different caller forces a fresh batch without changing any file.
    await missingCallerEnvironment.run(new AbortController(), () => bind());
    const empty = await graph('rebound', false);
    expect(empty.batches).toMatchObject([
      { files: [], directories: [], overflow: false },
    ]);
    expect(empty.projects.get(project('a'))).toBe('reused');
    expect(empty.projects.get(project('b'))).toBe('reused');
    expect(empty.collected).toEqual([project('b')]);

    await bind(['graph:check', 'proof:check']);
    const expanded = await graph('expanded', false);
    expect(expanded.projects.get(project('a'))).toBe('reused');
    expect(new Set(expanded.collected)).toEqual(both);
  });

  it('reuses the runtime graph check for an unaffected project with an unresolved external import', async () => {
    const { bind, external, file, graph, project, recordChange, source } =
      await createRuntimeGraphFixture();
    await bind();
    expect((await graph('cold', false)).collected).toContain(project('b'));
    const local = file('packages', 'a', 'src', 'local.ts');
    writeFileSync(
      local,
      `${readFileSync(local, 'utf8')}export const added = 1;\n`,
    );
    recordChange(local);
    const next = await graph('unrelated', false);
    expect(next.projects.get(project('a'))).toBe('incremental');
    expect(next.projects.get(project('b'))).toBe('reused');
    expect(next.collected).not.toContain(project('b'));

    writeFileSync(source, `${external}export * from '@fastpath/a/missing';\n`);
    recordChange(source);
    await graph('missing', true);
    await missingCallerEnvironment.run(new AbortController(), () => bind());
    const broken = await graph('still-missing', true);
    expect(broken.projects.get(project('b'))).toBe('reused');
    expect(broken.collected).toContain(project('b'));

    writeFileSync(source, external);
    recordChange(source);
    await graph('repaired', false);
    await bind();
    const repaired = await graph('still-repaired', false);
    expect(repaired.projects.get(project('b'))).toBe('reused');
    expect(repaired.collected).not.toContain(project('b'));

    writeFileSync(
      source,
      `${external}export const target = require.resolve('./helper.js');\n`,
    );
    recordChange(source);
    await graph('runtime-only', false);
    writeFileSync(
      local,
      `${readFileSync(local, 'utf8')}export const last = 2;\n`,
    );
    recordChange(local);
    const guarded = await graph('unrelated-with-runtime-query', false);
    expect(guarded.projects.get(project('b'))).toBe('reused');
    expect(guarded.collected).toContain(project('b'));
  });

  it('skips graph/proof SnapshotFacts and publishes the derived graph only after source facts commit', async () => {
    process.env.LIMINA_DAEMON_PREWARM = 'true';
    process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '20';
    const { configBuffer, file, recordChange, service, signal } =
      await createFastPathFixture();

    const prepared = await service.prepare(
      {
        canPublish: false,
        config: configBuffer,
        force: false,
        profile: false,
        purpose: 'complete',
        subscriptionCapabilities: ['graph:check', 'proof:check'],
      },
      signal,
    );
    service.releaseSnapshot(prepared.snapshotId);

    const localFile = file('packages', 'a', 'src', 'local.ts');
    writeFileSync(
      localFile,
      [
        'export const value: number = 1;',
        'export const addedExport: number = 2;',
        'export function compute() {',
        '  return 1;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    recordChange(localFile);
    await waitForIdle(service);
    expect(service.status().prewarm.completed).toBe(1);
    expect(service.status().governance.precomputed).toBe(0);

    const nextPrepared = await service.prepare(
      {
        canPublish: false,
        config: configBuffer,
        force: false,
        profile: false,
        purpose: 'complete',
        subscriptionCapabilities: [
          'graph:check',
          'proof:check',
          'source:check',
        ],
      },
      signal,
    );
    const configVersion = effectiveConfigVersion(receiveConfig(configBuffer));
    const graphFacts = await service.openFacts(
      {
        configVersion,
        domain: 'graph',
        generation: nextPrepared.generation,
        snapshotId: nextPrepared.snapshotId,
      },
      signal,
    );
    expect(graphFacts.metrics.adopted).toBe(0);
    service.releaseSnapshot(nextPrepared.snapshotId);

    // Hold the first draft after it has built the derived graph. The reader
    // must wait through a second edit instead of consuming that draft.
    const entered = Promise.withResolvers<AbortSignal>();
    const resume = Promise.withResolvers<void>();
    const prewarm = vi
      .spyOn(SnapshotFacts.prototype, 'prewarm')
      .mockImplementationOnce(
        async (_snapshot, _capabilities, prewarmSignal) => {
          entered.resolve(prewarmSignal);
          await resume.promise;
          prewarmSignal.throwIfAborted();
        },
      );

    writeFileSync(
      localFile,
      [
        'export const value: number = 1;',
        'export const addedExport: number = 3;',
        'export const anotherExport: number = 4;',
        'export function compute() {',
        '  return 1;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    recordChange(localFile);
    const draft = await Promise.race([entered.promise, waitForIdle(service)]);
    if (!draft) throw new Error('Expected the source preparation to start.');
    const waiting = service.requestGovernanceTask(
      { ...graphRule('task'), profile: true },
      signal,
    );
    await setImmediate();
    const before = service.status().prewarm;
    const other = file('packages', 'b', 'src', 'index.ts');
    writeFileSync(other, 'export const marker: number = 2;\n');
    recordChange(other);
    resume.resolve();
    const task = await waiting;
    expect(before).toMatchObject({ active: true, completed: 1, aborts: 0 });
    expect(draft.aborted).toBe(true);
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(service.status().prewarm).toMatchObject({
      completed: 2,
      preemptions: 1,
      lastBatch: { files: 2, status: 'committed' },
    });
    expect(task.kind).toBe('execute');
    expect(
      sumMetric(task.telemetry?.metrics, 'daemon.derived-graph.fast-path'),
    ).toBe(0);
    expect(
      sumMetric(task.telemetry?.metrics, 'graph.locked-projects.prepared'),
    ).toBe(0);
  });

  it('commits a complete batch before standalone reads and isolates graph-only acceleration from other tasks', async () => {
    process.env.LIMINA_DAEMON_PREWARM = 'true';
    process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS = '20';
    const { configBuffer, file, recordChange, service, signal } =
      await createFastPathFixture();

    service.admitCommand(vi.fn());
    const first = await service.requestGovernanceTask(
      graphRule('first'),
      signal,
    );
    expect(first.kind).toBe('execute');
    expect(service.reportGovernanceTask(graphSuccess('first', first))).toBe(
      true,
    );
    expect(service.beginFinish()).toBe(true);
    service.endCommand(true);

    const localFile = file('packages', 'a', 'src', 'local.ts');

    // 1. Body-only edit handled inside ['graph:check'] background prewarm.
    writeFileSync(
      localFile,
      [
        'export const value: number = 2;',
        'export function compute() {',
        '  return 2;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    recordChange(localFile);
    await waitForIdle(service);
    expect(service.status().prewarm.completed).toBe(1);
    expect(service.status().governance.precomputed).toBe(0);
    expect(service.status().derivedGraphFastPath).toMatchObject({
      hits: 0,
      misses: 0,
      residentPrograms: 0,
    });
    expect(
      await service.requestGovernanceTask(graphRule('query-3'), signal),
    ).toMatchObject({
      dataVersion: first.dataVersion,
      versions: first.versions,
      kind: 'skip',
    });

    // 2. Immediate t=0 foreground body-only edit reuses resident ts.Program.
    process.env.LIMINA_DAEMON_PREWARM = 'false';
    writeFileSync(
      localFile,
      [
        'export const value: number = 3;',
        'export function compute() {',
        '  const intermediate = 3;',
        '  return intermediate;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    recordChange(localFile);
    const immediate = await readStandaloneGraph(service, signal, 'immediate');
    expect(immediate.kind).toBe('skip');
    expect(immediate.dataVersion).toBe(first.dataVersion);
    expect(
      sumMetric(immediate.telemetry?.metrics, 'daemon.derived-graph.fast-path'),
    ).toBe(1);
    expect(service.status().derivedGraphFastPath).toMatchObject({
      hits: 1,
      misses: 0,
      residentPrograms: 1,
    });

    // 3. Identical bytes do not even need the graph accelerator.
    const futureTime = new Date(Date.now() + 5000);
    utimesSync(localFile, futureTime, futureTime);
    recordChange(localFile);
    const touched = await readStandaloneGraph(service, signal, 'touched');
    expect(touched.kind).toBe('skip');
    expect(
      sumMetric(touched.telemetry?.metrics, 'daemon.derived-graph.fast-path'),
    ).toBe(0);
    expect(service.status().derivedGraphFastPath.hits).toBe(1);

    // 4. Atomic-rename body-only save (tmp file + directory mtime update) hits.
    const temporaryFile = file('packages', 'a', 'src', 'local.ts.tmp');
    writeFileSync(
      temporaryFile,
      [
        'export const value: number = 4;',
        'export function compute() {',
        '  return 4;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    renameSync(temporaryFile, localFile);
    recordChange(temporaryFile);
    recordChange(file('packages', 'a', 'src'));
    recordChange(localFile);
    const atomic = await readStandaloneGraph(service, signal, 'atomic');
    expect(atomic.kind).toBe('skip');
    expect(
      sumMetric(atomic.telemetry?.metrics, 'daemon.derived-graph.fast-path'),
    ).toBe(1);
    expect(service.status().derivedGraphFastPath.hits).toBe(2);

    // 5. Fast path must NEVER poison source:check, proof:check, prepare(), or --force.
    const sourceManifest = await service.readGovernanceData(
      {
        kind: 'source-projects-manifest',
        checkId: 'sourceManifest',
        cache: true,
        profile: true,
      },
      signal,
    );
    expect(sourceManifest.payload).toHaveProperty('projects');
    expect(
      sumMetric(
        sourceManifest.telemetry?.metrics,
        'daemon.derived-graph.fast-path',
      ),
    ).toBe(0);

    const proofCoverage = await service.requestGovernanceTask(
      { ...coverageRule('proofCoverage'), profile: true },
      signal,
    );
    expect(proofCoverage.kind).toBe('execute');
    expect(
      sumMetric(
        proofCoverage.telemetry?.metrics,
        'daemon.derived-graph.fast-path',
      ),
    ).toBe(0);

    const publishable = await service.prepare(
      {
        canPublish: true,
        config: configBuffer,
        force: false,
        profile: true,
        purpose: 'complete',
        subscriptionCapabilities: [
          'graph:check',
          'proof:check',
          'source:check',
        ],
      },
      signal,
    );
    expect(
      sumMetric(publishable.telemetry?.metrics, 'daemon.prepare.reused'),
    ).toBe(0);
    expect(publishable.cachePublication?.kind).toBe('write');
    service.releaseSnapshot(publishable.snapshotId);

    // --force (cache: false) bypasses P2 even on a body-only edit.
    writeFileSync(
      localFile,
      [
        'export const value: number = 5;',
        'export function compute() {',
        '  return 5;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    recordChange(localFile);
    const forced = await service.requestGovernanceTask(
      { ...graphRule('forced'), cache: false, profile: true },
      signal,
    );
    expect(forced.kind).toBe('execute');
    expect(
      sumMetric(forced.telemetry?.metrics, 'daemon.derived-graph.fast-path'),
    ).toBe(0);
  });

  it('fails closed on semantic, import, elision, syntax, structural, symlink, and watcher hazards', async () => {
    process.env.LIMINA_DAEMON_PREWARM = 'false';
    const { file, recordChange, service, session, signal } =
      await createFastPathFixture();

    let check = 0;
    const runGraphTask = () =>
      readStandaloneGraph(service, signal, String(++check));

    const seed = await runGraphTask();
    expect(seed.kind).toBe('execute');

    const localFile = file('packages', 'a', 'src', 'local.ts');
    const elisionFile = file('packages', 'a', 'src', 'elision.ts');
    const declarationFile = file('packages', 'a', 'src', 'ambient.d.ts');
    const packageAConfig = file('packages', 'a', 'tsconfig.json');
    const packageBConfig = file('packages', 'b', 'tsconfig.json');

    const assertFastPathMiss = async (mutate: () => void) => {
      const missesBefore = service.status().derivedGraphFastPath.misses;
      mutate();
      const response = await runGraphTask();
      expect(
        sumMetric(
          response.telemetry?.metrics,
          'daemon.derived-graph.fast-path',
        ),
      ).toBe(0);
      expect(service.status().derivedGraphFastPath.misses).toBeGreaterThan(
        missesBefore,
      );
      return response;
    };

    const original = readFileSync(localFile, 'utf8');
    writeFileSync(localFile, `${original}\n`);
    recordChange(localFile);
    await runGraphTask();
    expect(service.status().derivedGraphFastPath.hits).toBe(1);
    for (const text of [
      `import type { marker } from '@fastpath/b';\n${original}`,
      original,
    ]) {
      await assertFastPathMiss(() => {
        writeFileSync(localFile, text);
        recordChange(localFile);
      });
    }

    // 1. Exported type annotation change.
    await assertFastPathMiss(() => {
      writeFileSync(
        localFile,
        [
          "export const value: string = 'changed';",
          'export function compute() {',
          '  return 1;',
          '}',
          'export function touch(): void {}',
          '',
        ].join('\n'),
      );
      recordChange(localFile);
    });

    // 2. Inferred return type change (no explicit return annotation).
    await assertFastPathMiss(() => {
      writeFileSync(
        localFile,
        [
          "export const value: string = 'changed';",
          'export function compute() {',
          "  return 'now-a-string';",
          '}',
          'export function touch(): void {}',
          '',
        ].join('\n'),
      );
      recordChange(localFile);
    });

    // 3. Elided-to-runtime import transition (.d.ts and FileDependencyFacts stay
    //    identical, while emitted .js begins retaining '@fastpath/b').
    await assertFastPathMiss(() => {
      writeFileSync(
        elisionFile,
        [
          "import { marker } from '@fastpath/b';",
          'export type MarkerType = typeof marker;',
          'export function useMarker(): void {',
          '  void marker;',
          '}',
          '',
        ].join('\n'),
      );
      recordChange(elisionFile);
    });

    // 4. New static import changes derived-reference-graph edges.
    const withDynamic = await assertFastPathMiss(() => {
      writeFileSync(
        localFile,
        [
          "export const value: string = 'changed';",
          'export function compute() {',
          "  return import('@fastpath/b');",
          '}',
          'export function touch(): void {}',
          '',
        ].join('\n'),
      );
      recordChange(localFile);
    });
    expect(withDynamic.kind).toBe('execute');
    if (withDynamic.kind === 'execute') {
      const graph = withDynamic.payload as DerivedReferenceGraphData;
      expect(
        graph.edges.some(
          (edge) => edge.from === packageAConfig && edge.to === packageBConfig,
        ),
      ).toBe(true);
    }

    // 5. Syntax error fails closed.
    await assertFastPathMiss(() => {
      writeFileSync(localFile, 'export const value: number = ;\n');
      recordChange(localFile);
    });
    // Restore valid syntax before continuing.
    writeFileSync(
      localFile,
      [
        'export const value: number = 1;',
        'export function compute() {',
        '  return 1;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    recordChange(localFile);
    await runGraphTask();

    // 6. Declaration file (.d.ts) edit fails closed.
    await assertFastPathMiss(() => {
      writeFileSync(
        declarationFile,
        'export declare const ambientFlag: string;\n',
      );
      recordChange(declarationFile);
    });

    // 7. New sibling file in observed directory fails closed.
    const siblingFile = file('packages', 'a', 'src', 'added.ts');
    await assertFastPathMiss(() => {
      writeFileSync(siblingFile, 'export const added = 1;\n');
      recordChange(siblingFile);
    });

    // 8. Deleted file fails closed.
    await assertFastPathMiss(() => {
      unlinkSync(siblingFile);
      recordChange(siblingFile);
    });

    // 9. tsconfig.json edit fails closed.
    await assertFastPathMiss(() => {
      writeFileSync(
        packageAConfig,
        JSON.stringify({
          compilerOptions: {
            types: [],
            lib: ['es5'],
            module: 'NodeNext',
            strict: true,
            noEmit: true,
            noUnusedLocals: false,
          },
          include: ['src/**/*.ts'],
        }),
      );
      recordChange(packageAConfig);
    });

    // 10. Symlink replacement of governed source file fails closed.
    const symlinkTarget = file('packages', 'a', 'external-local.ts');
    writeFileSync(
      symlinkTarget,
      [
        'export const value: number = 99;',
        'export function compute() {',
        '  return 99;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    await assertFastPathMiss(() => {
      unlinkSync(localFile);
      symlinkSync(symlinkTarget, localFile);
      recordChange(localFile);
    });
    // Restore regular file before testing watcher hazards.
    unlinkSync(localFile);
    writeFileSync(
      localFile,
      [
        'export const value: number = 1;',
        'export function compute() {',
        '  return 1;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    recordChange(localFile);
    await runGraphTask();

    // 11. Known loss blocks even probing the accelerator. Only a new
    // complete preparation can restore coverage.
    const beforeLoss = service.status().derivedGraphFastPath;
    writeFileSync(
      localFile,
      [
        'export const value: number = 2;',
        'export function compute() {',
        '  return 2;',
        '}',
        'export function touch(): void {}',
        '',
      ].join('\n'),
    );
    recordChange(undefined);
    expect(session.isDegraded).toBe(true);
    const recovered = await runGraphTask();
    expect(
      sumMetric(recovered.telemetry?.metrics, 'daemon.derived-graph.fast-path'),
    ).toBe(0);
    expect(service.status().derivedGraphFastPath.hits).toBe(beforeLoss.hits);
    expect(service.status().derivedGraphFastPath.misses).toBe(
      beforeLoss.misses,
    );
    expect(session.isDegraded).toBe(false);

    // 12. Degraded watcher fails closed without invoking the fast path.
    const degradedSpy = vi
      .spyOn(session, 'isDegraded', 'get')
      .mockReturnValue(true);
    try {
      const hitsBefore = service.status().derivedGraphFastPath.hits;
      writeFileSync(
        localFile,
        [
          'export const value: number = 3;',
          'export function compute() {',
          '  return 3;',
          '}',
          'export function touch(): void {}',
          '',
        ].join('\n'),
      );
      const degradedResponse = await runGraphTask();
      expect(
        sumMetric(
          degradedResponse.telemetry?.metrics,
          'daemon.derived-graph.fast-path',
        ),
      ).toBe(0);
      expect(service.status().derivedGraphFastPath.hits).toBe(hitsBefore);
    } finally {
      degradedSpy.mockRestore();
    }
  });

  it('rejects duplicate direct implementations before admitting a derived graph', async () => {
    process.env.LIMINA_DAEMON_PREWARM = 'false';
    const { file, recordChange, service, signal } = await createFastPathFixture(
      { multiOwner: true },
    );
    await expect(
      service.requestGovernanceTask(graphRule('first'), signal),
    ).rejects.toThrow('Duplicate implementation owner');
    const sharedFile = file('packages', 'a', 'src', 'shared.ts');
    writeFileSync(sharedFile, 'export const sharedValue: number = 2;\n');
    recordChange(sharedFile);
    await expect(
      service.requestGovernanceTask(graphRule('second'), signal),
    ).rejects.toThrow('Duplicate implementation owner');
    expect(service.status().derivedGraphFastPath.hits).toBe(0);
  });
});
