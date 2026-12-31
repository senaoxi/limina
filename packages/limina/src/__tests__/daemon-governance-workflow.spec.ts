import { effectiveConfigVersion } from '#config/analysis-version';
import type { ResolvedLiminaConfig } from '#config/runner';
import { receiveConfig, transferConfig } from '#config/transfer';
import {
  collectUserTsconfigGraph,
  validateUserTsconfigGraph,
} from '#core/tsconfig/actions';
import { normalizeAbsolutePath } from '#utils/path';
import { missingCallerEnvironment } from '#utils/request-signal';
import { workflowMode } from '#utils/workflow-mode';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, {
  existsSync,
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
import { mkdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import path from 'pathe';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {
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
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { LiminaStructuredError } from '../check-reporting/errors';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import * as executionInputs from '../core/analysis-cache/execution-inputs';
import {
  collectValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import { ChangeJournal } from '../daemon/change-journal';
import type { DaemonComputeClient } from '../daemon/compute-client';
import { DaemonComputeService } from '../daemon/compute-service';
import {
  rehydratePreparedGraph,
  rehydrateValidatedWorkspace,
} from '../daemon/compute-snapshot';
import { statStamp } from '../daemon/governance-data';
import { KnipGovernanceTracker } from '../daemon/knip-governance-state';
import type {
  PrepareRequest,
  ReadGovernanceDataRequest,
  RegionFileOwnersData,
  ReportGovernanceTask,
  RequestGovernanceTask,
} from '../daemon/protocol';
import { WorkspaceSession } from '../daemon/session';
import * as watcherBackend from '../daemon/watcher-backend';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import { graphExportPaths, isRunGraphCheckImpl } from '../graph-check/runner';
import { GraphLogger } from '../logger';
import { createWorkspaceValidationTask } from '../pipeline/execution-tasks';
import { runDefaultCheckWithResult } from '../pipeline/runner';
import { LiminaPreflightManager } from '../preflight';
import { publishDetachedAnalysisCache } from '../preflight/analysis-cache-store';
import { computeDaemonConfigHash } from '../preflight/config-observation';
import {
  beginDaemonFinish,
  DaemonComputeDisconnectedError,
  withDaemonSession,
} from '../preflight/daemon-bridge';
import { materializeProducerDeclarationMirrors } from '../preflight/materialization';
import { proofPolicy } from '../proof/plan';
import { isRunProofCheckImpl } from '../proof/runner';
import type { SourceCheckIssue } from '../source-check/report';
import { isRunSourceCheckImpl } from '../source-check/runner';
import { ensureBuilt } from '../typecheck/checker/build-runner';
import { createDefaultRunner } from '../typecheck/targets';
import {
  coverageRule,
  graphRule,
  graphSuccess,
} from './helpers/daemon-governance';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';
import {
  createSvelteProducerWorkspace,
  observeConfig,
} from './helpers/producer-workspace';

const execFileAsync = promisify(execFile);
const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

const cleanups: (() => void)[] = [];

beforeEach(() => {
  // These governance tests supply journal events explicitly or exercise
  // independent input revalidation without delivery. Keep the production
  // watch plans and directory identities, but isolate native subscription
  // callbacks and teardown. daemon-watch and daemon integration exercise
  // actual native delivery separately.
  vi.spyOn(watcherBackend, 'loadWatcherBackend').mockResolvedValue({
    subscribe: async () => ({ unsubscribe: async () => {} }),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function createWorkspace(files: Record<string, string>) {
  const rawRoot = mkdtempSync(path.join(tmpdir(), 'limina-daemon-gov-'));
  const root = normalizeAbsolutePath(realpathSync.native(rawRoot));
  cleanups.push(() => rmSync(root, { force: true, recursive: true }));
  const file = createFixturePathResolver(root);
  const write = (relativePath: string, content: string) => {
    const target = file(relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
    return target;
  };
  for (const [relativePath, content] of Object.entries(files)) {
    write(relativePath, content);
  }
  return { file, root, write };
}

function makeConfig(
  root: string,
  overrides: Partial<ResolvedLiminaConfig> = {},
): ResolvedLiminaConfig {
  const file = createFixturePathResolver(root);
  return withFixtureGovernanceRoot({
    cache: false,
    configPath: file('limina.config.mjs'),
    rootDir: root,
    source: { knip: false },
    ...overrides,
  });
}

function tsOptions(extra: Record<string, unknown> = {}) {
  return {
    module: 'ESNext',
    moduleResolution: 'Bundler',
    noEmit: true,
    strict: true,
    target: 'ES2023',
    types: [],
    ...extra,
  };
}

async function captureCliTransfer(
  root: string,
  command: 'check' | 'graph' = 'check',
): Promise<{ configHash: string; payload: Buffer; qualified: boolean }> {
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `import { loadConfig } from './src/config/runner.ts';
       import { prepareDaemonConfigTransfer } from './src/preflight/config-observation.ts';
       const config = await loadConfig({ command: process.argv[2], cwd: process.argv[1] });
       const transfer = prepareDaemonConfigTransfer(config);
       process.stdout.write(JSON.stringify({
         configHash: transfer.configHash,
         payload: transfer.payload.toString('base64'),
         qualified: transfer.qualified,
       }));`,
      root,
      command,
    ],
    { cwd: packageRoot, encoding: 'utf8' },
  );
  const parsed = JSON.parse(stdout) as {
    configHash: string;
    payload: string;
    qualified: boolean;
  };
  return {
    configHash: parsed.configHash,
    payload: Buffer.from(parsed.payload, 'base64'),
    qualified: parsed.qualified,
  };
}

function startService(root: string) {
  let service: DaemonComputeService | undefined;
  const session = new WorkspaceSession((changed) => {
    service?.onWorkspaceInvalidated(changed);
  });
  service = new DaemonComputeService({ root, session });
  cleanups.push(() => {
    service?.close();
    session.close();
  });
  return { service, session };
}

// Keep host notifications (including delayed fixture creation) separate
// from tests that inject a precise sequence of watcher events.
function manualChanges(session: WorkspaceSession) {
  const record = session.recordChange.bind(session);
  vi.spyOn(session, 'recordChange').mockImplementation(() => {});
  return record;
}

function observeFixtureWrites(
  session: WorkspaceSession,
  workspace: ReturnType<typeof createWorkspace>,
) {
  const record = manualChanges(session);
  const write = workspace.write;
  vi.spyOn(workspace, 'write').mockImplementation((name, content) => {
    // A non-recursive subscription first receives the new directory name
    // on its nearest existing parent, even if it moved in with files.
    let first = workspace.file(name);
    while (!existsSync(path.dirname(first))) first = path.dirname(first);
    const file = write(name, content);
    if (first === file) record(file);
    else record(first, 'directory');
    return file;
  });
  return record;
}

function publishCommand(service: DaemonComputeService): void {
  expect(service.beginFinish()).toBe(true);
  service.endCommand(true);
}

describe('daemon governance workflow', () => {
  describe('configHash gate and slim transfer', () => {
    it('transfers only Knip cache settings and keeps file edits out of configHash', async () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'packages/app/package.json': JSON.stringify({ name: '@example/app' }),
        'packages/uncached/package.json': JSON.stringify({
          name: '@example/uncached',
        }),
        'packages/other/package.json': JSON.stringify({ name: 'other' }),
        'index.html': 'initial',
        'limina.config.mjs': `export default {
  source: {
    runtimeModules: ['runtime-only'],
    knip: {
      root: { cache: { dependencies: ['index.html'] }, ignoreFiles: [] },
      workspaces: {
        ' @example/app ': {
          cache: { dependencies: ['../shared.json'] },
          entry: [],
        },
        '@example/uncached': { cache: false, ignoreFiles: [] },
        other: { cache: true, ignoreDependencies: [] },
      },
    },
  },
};`,
      });
      const initial = await captureCliTransfer(workspace.root);
      expect(initial.qualified).toBe(true);
      expect(receiveConfig(initial.payload).source).toEqual({
        knip: {
          root: { cache: { dependencies: ['index.html'] } },
          workspaces: {
            '@example/app': { cache: { dependencies: ['../shared.json'] } },
            '@example/uncached': { cache: false },
          },
        },
      });
      workspace.write('index.html', 'changed');
      workspace.write('packages/shared.json', '{}');
      expect((await captureCliTransfer(workspace.root)).configHash).toBe(
        initial.configHash,
      );
    });

    it('keeps the boolean Knip slice when the final owner declarations default to cached without file inputs', () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'packages/app/package.json': JSON.stringify({ name: 'app' }),
        'packages/uncached/package.json': JSON.stringify({ name: 'uncached' }),
      });
      const config = makeConfig(workspace.root, {
        source: {
          knip: {
            root: { cache: { dependencies: [] }, entry: [] },
            workspaces: {
              app: { cache: { dependencies: ['old.html'] } },
              ' app ': { ignoreDependencies: [] },
              uncached: { cache: false },
              ' uncached ': { cache: true },
            },
          },
        },
      });
      expect(receiveConfig(transferConfig(config)!).source).toEqual({
        knip: true,
      });
    });

    it('strips client-only fields, ignores concurrency, tolerates plugin functions, and rejects opaque values outside plugins', () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'limina.config.mjs': 'export default {};\n',
      });
      const base = makeConfig(workspace.root, {
        concurrency: { tasks: 1 },
        graph: { rules: [{ from: 'tsconfig.json' }] },
        pipelines: { custom: ['graph:check'] },
        proof: { allowlist: [{ file: 'a.ts', reason: 'ignored' }] },
        regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
        release: { contentHash: {} },
        source: { forbidCrossPackageRelativeImports: true, knip: true },
      });
      const withDifferentConcurrency = {
        ...base,
        concurrency: { tasks: 8 },
      };
      expect(effectiveConfigVersion(withDifferentConcurrency)).toBe(
        effectiveConfigVersion(base),
      );

      const withPluginFunction = {
        ...base,
        plugins: [{ name: 'demo', run: () => 'ok' }],
      } as ResolvedLiminaConfig;
      const versionWithPlugin = effectiveConfigVersion(withPluginFunction);
      expect(versionWithPlugin).toBeDefined();
      expect(versionWithPlugin).toBe(
        effectiveConfigVersion({
          ...base,
          plugins: [{ name: 'demo', run: () => 'different-closure' }],
        } as ResolvedLiminaConfig),
      );

      const payload = transferConfig(withPluginFunction);
      expect(payload).toBeDefined();
      const received = receiveConfig(payload!);
      expect(received.graph).toBeUndefined();
      expect(received.proof).toBeUndefined();
      expect(received.release).toBeUndefined();
      expect(received.pipelines).toBeUndefined();
      expect(received.concurrency).toBeUndefined();
      expect('plugins' in received).toBe(false);
      expect(received.cache).toBe(false);
      expect(received.regions).toEqual(base.regions);
      expect(received.source).toEqual({ knip: true });
      expect(effectiveConfigVersion(received)).toBe(versionWithPlugin);

      const withOpaqueOutsidePlugins = {
        ...base,
        graph: { rules: [], customHook: () => 'opaque' },
      } as unknown as ResolvedLiminaConfig;
      expect(effectiveConfigVersion(withOpaqueOutsidePlugins)).toBeUndefined();
      expect(transferConfig(withOpaqueOutsidePlugins)).toBeUndefined();

      // Without CLI load observation, the config snapshot is incomplete.
      const unObserved = computeDaemonConfigHash(base);
      expect(unObserved.qualified).toBe(false);
      expect(unObserved.configHash.startsWith('unqualified:')).toBe(true);
    });

    it('keeps configHash invariant across command and mtime-only touch, and resets daemon on config/import/dependency changes', async () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'helpers/flag.mjs': 'export const flag = "v1";\n',
        'helpers/dep.txt': 'A\n',
        'limina.config.mjs': `import { flag } from './helpers/flag.mjs';
export default {
  cache: { dependencies: ['./helpers/dep.txt'] },
  regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
  graph: { rules: flag === 'v1' ? [] : [{ from: 'tsconfig.json' }] },
};
`,
        'tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['src/index.ts'],
        }),
        'src/index.ts': 'export const x = 1;\n',
      });
      const initial = await captureCliTransfer(workspace.root, 'check');
      expect(initial.qualified).toBe(true);
      const otherCommand = await captureCliTransfer(workspace.root, 'graph');
      expect(otherCommand.configHash).toBe(initial.configHash);

      // Byte-identical mtime touch must not invalidate configHash.
      const future = new Date(Date.now() + 60_000);
      utimesSync(workspace.file('helpers', 'dep.txt'), future, future);
      const touched = await captureCliTransfer(workspace.root, 'check');
      expect(touched.configHash).toBe(initial.configHash);

      const { service } = startService(workspace.root);
      const signal = new AbortController().signal;
      expect(
        await service.bindWorkspace(
          {
            config: initial.payload,
            configHash: initial.configHash,
            rootDir: workspace.root,
          },
          signal,
        ),
      ).toMatchObject({
        analysis: expect.objectContaining({ mode: 'cold' }),
        configHash: initial.configHash,
        reset: false,
      });

      await service.validateWorkspace(signal);
      service.admitCommand(vi.fn());
      const firstTask = await service.requestGovernanceTask(
        graphRule('firstTask'),
        signal,
      );
      expect(firstTask.kind).toBe('execute');
      expect(
        service.reportGovernanceTask(graphSuccess('firstTask', firstTask)),
      ).toBe(true);
      publishCommand(service);
      expect(service.status().taskMemoSize).toBe(1);

      // Mutate local imported module -> hash changes -> daemon resets.
      workspace.write('helpers/flag.mjs', 'export const flag = "v2";\n');
      const afterImport = await captureCliTransfer(workspace.root, 'check');
      expect(afterImport.configHash).not.toBe(initial.configHash);
      expect(
        await service.bindWorkspace(
          {
            config: afterImport.payload,
            configHash: afterImport.configHash,
            rootDir: workspace.root,
          },
          signal,
        ),
      ).toMatchObject({
        analysis: expect.objectContaining({ mode: 'cold' }),
        configHash: afterImport.configHash,
        reset: true,
      });
      expect(service.status()).toMatchObject({
        configResets: 1,
        taskMemoSize: 0,
      });

      // Mutate cache.dependencies -> hash changes again.
      workspace.write('helpers/dep.txt', 'B\n');
      const afterDependency = await captureCliTransfer(workspace.root, 'check');
      expect(afterDependency.configHash).not.toBe(afterImport.configHash);
    });
  });

  describe('B-2 user-side tsconfig graph hard gate', () => {
    it('reports self-loops and multi-node cycles simultaneously, source references, and invalid targets', () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'limina.config.mjs': 'export default {};\n',
        'self/tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.json' }],
        }),
        'b/tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: '../c/tsconfig.json' }],
        }),
        'c/tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: '../b/tsconfig.json' }],
        }),
        'src-with-empty/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
          references: [],
        }),
        'src-with-empty/index.ts': 'export const a = 1;\n',
        'named/tsconfig.json': JSON.stringify({
          files: [],
          references: [
            { path: './tsconfig.lib.json' },
            { path: './tsconfig.missing.json' },
            { path: '../.limina/tsconfig/fake.json' },
            { path: '../outside/tsconfig.json' },
          ],
        }),
        'named/tsconfig.lib.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
          references: [{ path: '../src-with-empty/tsconfig.json' }],
        }),
        'named/index.ts': 'export const b = 2;\n',
        '.limina/tsconfig/fake.json': JSON.stringify({ files: [] }),
        'outside/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'outside/index.ts': 'export const o = 3;\n',
      });
      const config = makeConfig(workspace.root);
      const outsidePath = workspace.file('outside', 'tsconfig.json');
      const graph = collectUserTsconfigGraph({
        config,
        entryConfigPaths: [
          workspace.file('self', 'tsconfig.json'),
          workspace.file('b', 'tsconfig.json'),
          workspace.file('c', 'tsconfig.json'),
          workspace.file('src-with-empty', 'tsconfig.json'),
          workspace.file('named', 'tsconfig.json'),
        ],
        isInActivatedRegion: (configPath) =>
          normalizeAbsolutePath(configPath) !== outsidePath,
      });
      const result = validateUserTsconfigGraph(config, graph);
      expect(result.passed).toBe(false);
      const cycles = result.violations.filter((v) => v.kind === 'cycle');
      expect(cycles).toHaveLength(2);
      const sourceReferences = result.violations.filter(
        (v) => v.kind === 'source-has-references',
      );
      expect(sourceReferences.map((v) => v.configPath)).toEqual(
        expect.arrayContaining([
          workspace.file('src-with-empty', 'tsconfig.json'),
          workspace.file('named', 'tsconfig.lib.json'),
        ]),
      );
      expect(
        result.violations.filter((v) => v.kind === 'invalid-reference-target'),
      ).toHaveLength(2);
      expect(
        result.violations.filter((v) => v.kind === 'outside-region-reference'),
      ).toHaveLength(1);
    });

    it('rechecks nested package scopes and new entries between validation and graph preparation', async () => {
      const entry = JSON.stringify({
        compilerOptions: tsOptions(),
        files: ['index.ts'],
      });
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'limina.config.mjs': 'export default { cache: false };',
        'index.ts': 'export const value = 1;',
        'tsconfig.json': entry,
        'nested/package.json': JSON.stringify({ name: 'nested' }),
        'nested/index.ts': 'export const nested = 1;',
        'nested/tsconfig.json': entry,
        'new/index.ts': 'export const added = 1;',
      });
      const config = makeConfig(workspace.root, {
        regions: { scope: { extendNestedPackageScopes: true } },
      });
      const { service } = startService(workspace.root);
      const signal = new AbortController().signal;
      const payload = transferConfig(config)!;
      service.admitCommand(vi.fn());
      await service.bindWorkspace(
        { config: payload, configHash: 'h1', rootDir: workspace.root },
        signal,
      );
      await service.validateWorkspace(signal);
      workspace.write('nested/package.json', '{}');
      workspace.write('new/tsconfig.json', entry);
      const response = await service.prepare(
        {
          canPublish: false,
          config: payload,
          force: false,
          profile: false,
          purpose: 'complete',
          subscriptionCapabilities: ['checker:build'],
        },
        signal,
      );
      expect(response.workspaceContext?.sourceConfigPaths).toEqual([
        workspace.file('nested/tsconfig.json'),
        workspace.file('new/tsconfig.json'),
        workspace.file('tsconfig.json'),
      ]);
      service.releaseSnapshot(response.snapshotId);
    });

    it('rechecks a repaired config under node_modules before its notification arrives', async () => {
      const folder = 'node_modules/repo';
      const entry = { compilerOptions: tsOptions(), files: ['index.ts'] };
      const workspace = createWorkspace({
        [`${folder}/package.json`]: '{"name":"app","private":true}',
        [`${folder}/limina.config.mjs`]: 'export default {}',
        [`${folder}/tsconfig.json`]: JSON.stringify({
          ...entry,
          references: [],
        }),
        [`${folder}/index.ts`]: 'export {}',
      });
      const rootDirectory = workspace.file(folder);
      const { service } = startService(rootDirectory);
      const signal = new AbortController().signal;
      const config = transferConfig(makeConfig(rootDirectory))!;
      const request = { config, configHash: 'h1', rootDir: rootDirectory };
      await service.bindWorkspace(request, signal);
      await expect(service.validateWorkspace(signal)).rejects.toBeInstanceOf(
        LiminaStructuredError,
      );
      workspace.write(`${folder}/tsconfig.json`, JSON.stringify(entry));
      await service.bindWorkspace(request, signal);
      await expect(service.validateWorkspace(signal)).resolves.toBeUndefined();
    });

    it('enforces B-2 inside daemon before delivering any graph and blocks downstream tasks until repaired', async () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'limina.config.mjs': `export default {
  cache: false,
  regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
  source: { knip: false },
};
`,
        'tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['src/index.ts'],
          references: [],
        }),
        'src/index.ts': 'export const value = 1;\n',
      });
      const config = makeConfig(workspace.root, {
        cache: undefined,
        regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
      });
      const run = await runDefaultCheckWithResult(config, {
        checkIssueReport: { defer: true },
      });
      expect(run.passed).toBe(false);
      const byLabel = new Map(run.results.map((task) => [task.label, task]));
      expect(byLabel.get('workspace:validate')?.status).toBe('failed');
      expect(byLabel.get('graph:check')?.status).toBe('blocked');
      expect(byLabel.get('source:check')?.status).toBe('blocked');

      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
      observeFixtureWrites(session, workspace);
      const transfer = transferConfig(config)!;
      await service.bindWorkspace(
        { config: transfer, configHash: 'h1', rootDir: workspace.root },
        signal,
      );
      await expect(service.validateWorkspace(signal)).rejects.toBeInstanceOf(
        LiminaStructuredError,
      );
      // Cached failure continues rejecting until the tsconfig is repaired.
      await expect(service.validateWorkspace(signal)).rejects.toBeInstanceOf(
        LiminaStructuredError,
      );
      // Daemon refuses to deliver intermediate derived graphs or prepared snapshots.
      await expect(
        service.requestGovernanceTask(graphRule('query-2'), signal),
      ).rejects.toBeInstanceOf(LiminaStructuredError);
      await expect(
        service.prepare(
          {
            canPublish: false,
            config: transfer,
            force: false,
            profile: false,
            purpose: 'complete',
            subscriptionCapabilities: ['checker:build'],
          },
          signal,
        ),
      ).rejects.toBeInstanceOf(LiminaStructuredError);

      // Repair source tsconfig by removing references.
      const future = new Date(Date.now() + 5000);
      workspace.write(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['src/index.ts'],
        }),
      );
      utimesSync(workspace.file('tsconfig.json'), future, future);
      await expect(service.validateWorkspace(signal)).resolves.toBeUndefined();
      service.admitCommand(vi.fn());
      const requestAfterRepair = await service.requestGovernanceTask(
        graphRule('requestAfterRepair'),
        signal,
      );
      expect(requestAfterRepair.kind).toBe('execute');
      expect(
        service.reportGovernanceTask(
          graphSuccess('requestAfterRepair', requestAfterRepair),
        ),
      ).toBe(true);
      publishCommand(service);
      const cachedSkip = await service.requestGovernanceTask(
        graphRule('cachedSkip'),
        signal,
      );
      expect(cachedSkip.kind).toBe('skip');
    });
  });

  describe('B-1 centralized Glob graph.rules and continuation', () => {
    it('enforces allow whitelist, deny precedence, multi-rule AND conjunction, literal validation, and unmatched wildcard warnings', async () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [
            { path: './a/tsconfig.json' },
            { path: './b/tsconfig.json' },
            { path: './c/tsconfig.json' },
          ],
        }),
        'a/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'b/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'c/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'a/index.ts':
          'import { b } from "../b/index"; import { c } from "../c/index"; export const a = b + c;\n',
        'b/index.ts': 'export const b = 1;\n',
        'c/index.ts': 'export const c = 2;\n',
      });
      const warnSpy = vi
        .spyOn(GraphLogger, 'warn')
        .mockImplementation(() => {});
      const issues: LiminaCheckIssue[] = [];
      const config = makeConfig(workspace.root, {
        graph: {
          rules: [
            // Rule 0: allow only b, deny b (deny > allow); c is outside whitelist.
            {
              from: ['a/tsconfig.json'],
              allow: { refs: [{ path: 'b/tsconfig.json', reason: 'only b' }] },
              deny: { refs: [{ path: 'b/tsconfig.json', reason: 'deny b' }] },
            },
            // Rule 1: empty allow.refs forbids all references (AND conjunction with rule 0).
            {
              from: 'a/tsconfig.json',
              allow: { refs: [] },
            },
            // Rule 2: literal targeting solution config, bare directory, .limina/, and missing file.
            {
              from: 'tsconfig.json',
              deny: {
                refs: [
                  { path: 'b', reason: 'bare dir' },
                  { path: '.limina/tsconfig/x.json', reason: 'managed' },
                  { path: 'missing/tsconfig.json', reason: 'missing' },
                ],
              },
            },
            // Rule 3: wildcard matching 0 source configs -> warning only.
            {
              from: 'nope/*/tsconfig.json',
              deny: { refs: [] },
            },
          ],
        },
        regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
      });
      const isPassed = await isRunGraphCheckImpl(config, {
        issues,
        report: { defer: true },
      });
      expect(isPassed).toBe(false);
      const denied = issues.filter(
        (issue) => issue.code === LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
      );
      // Both rule 0 and rule 1 report violations for a -> b and a -> c (4 total).
      expect(denied.length).toBeGreaterThanOrEqual(4);
      const invalid = issues.filter(
        (issue) => issue.code === LIMINA_CHECK_ISSUE_CODES.graphConfigInvalid,
      );
      expect(invalid.length).toBeGreaterThanOrEqual(1);
      expect(warnSpy).toHaveBeenCalled();
    });

    it('lets source:check and proof:check continue on B-1.2 denial in default check', async () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [
            { path: './a/tsconfig.json' },
            { path: './b/tsconfig.json' },
          ],
        }),
        'a/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'b/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'a/index.ts': 'import { b } from "../b/index"; export const a = b;\n',
        'b/index.ts': 'export const b = 1;\n',
      });
      const config = makeConfig(workspace.root, {
        graph: {
          rules: [
            {
              from: 'a/tsconfig.json',
              deny: { refs: [{ path: 'b/tsconfig.json', reason: 'no b' }] },
            },
          ],
        },
        regions: {
          checkers: { tsc: { include: ['tsconfig.json'] } },
        },
      });
      const run = await runDefaultCheckWithResult(config, {
        checkIssueReport: { defer: true },
      });
      expect(run.passed).toBe(false);
      const byLabel = new Map(run.results.map((task) => [task.label, task]));
      expect(byLabel.get('graph:check')?.status).toBe('failed');
      expect(byLabel.get('source:check')?.status).toBe('passed');
      expect(byLabel.get('proof:check')?.status).toBe('passed');
      expect(byLabel.get('checker:build')?.status).not.toBe('blocked');
    });

    it('keeps .limina/tsconfig absent, blocks all downstream tasks, and rejects cyclic graphs inside daemon', async () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [
            { path: './a/tsconfig.json' },
            { path: './b/tsconfig.json' },
          ],
        }),
        'a/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'b/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'a/index.ts':
          'import { b } from "../b/index"; export const a = b + 1;\n',
        'b/index.ts':
          'import { a } from "../a/index"; export const b = a + 1;\n',
      });
      const config = makeConfig(workspace.root, {
        regions: {
          checkers: { tsc: { include: ['tsconfig.json'] } },
        },
      });
      const run = await runDefaultCheckWithResult(config, {
        checkIssueReport: { defer: true },
      });
      expect(run.passed).toBe(false);
      expect(existsSync(workspace.file('.limina', 'tsconfig'))).toBe(false);
      const byLabel = new Map(run.results.map((task) => [task.label, task]));
      expect(byLabel.get('graph:materialize')?.status).toBe('failed');
      expect(byLabel.get('checker:build')?.status).toBe('blocked');
      expect(byLabel.get('graph:check')?.status).toBe('blocked');
      expect(byLabel.get('source:check')?.status).toBe('blocked');
      expect(byLabel.get('proof:check')?.status).toBe('blocked');
      expect(
        run.issues.some(
          (issue) =>
            issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
        ),
      ).toBe(true);
      const cycleDetail =
        run.issues
          .find(
            (issue) =>
              issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
          )
          ?.detailLines?.join('\n') ?? '';
      expect(cycleDetail).toContain('import:');

      // Daemon refuses to deliver a cyclic derived-reference-graph.
      const { service } = startService(workspace.root);
      const signal = new AbortController().signal;
      await service.bindWorkspace(
        {
          config: transferConfig(config)!,
          configHash: 'cycle-h1',
          rootDir: workspace.root,
        },
        signal,
      );
      let daemonCycleError: unknown;
      try {
        await service.requestGovernanceTask(graphRule('query-5'), signal);
      } catch (error) {
        daemonCycleError = error;
      }
      expect(daemonCycleError).toBeInstanceOf(LiminaStructuredError);
      expect(
        (daemonCycleError as LiminaStructuredError).issues.some(
          (issue) =>
            issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
        ),
      ).toBe(true);
      expect(existsSync(workspace.file('.limina', 'tsconfig'))).toBe(false);
    });
  });

  describe('task skip protocol, extends watching, owners, and ABA guard', () => {
    it('skips body-only edits with unchanged derived graph, honors cache:false, deduplicates clientHasVersion, and returns 0/1/N file owners', async () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [
            { path: './a/tsconfig.json' },
            { path: './b/tsconfig.json' },
          ],
        }),
        'a/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts', '../shared.d.ts'],
          liminaOptions: {
            declarationContexts: [
              { file: '../shared.d.ts', config: './tsconfig.json' },
            ],
          },
        }),
        'b/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts', '../shared.d.ts'],
          liminaOptions: {
            declarationContexts: [
              { file: '../shared.d.ts', config: '../a/tsconfig.json' },
            ],
          },
        }),
        'a/index.ts': 'export function a(): number { return 1; }\n',
        'b/index.ts': 'export function b(): number { return 2; }\n',
        'shared.d.ts': 'declare global { const SHARED: number; }\nexport {};\n',
      });
      const config = makeConfig(workspace.root, {
        cache: undefined,
        regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
      });
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
      observeFixtureWrites(session, workspace);
      await service.bindWorkspace(
        {
          config: transferConfig(config)!,
          configHash: 'h1',
          rootDir: workspace.root,
        },
        signal,
      );

      const notify = vi.fn();
      service.admitCommand(notify);
      const first = await service.requestGovernanceTask(
        graphRule('first'),
        signal,
      );
      expect(first.kind).toBe('execute');
      if (first.kind !== 'execute') throw new Error('Expected execute reply.');
      expect(first.payload).toBeDefined();
      expect(notify).not.toHaveBeenCalled();
      expect(service.reportGovernanceTask(graphSuccess('first', first))).toBe(
        true,
      );

      publishCommand(service);
      // Body-only edit preserves derived-reference-graph dataVersion -> skip.
      workspace.write(
        'a/index.ts',
        'export function a(): number { return 42; }\n',
      );
      const afterBodyEdit = await service.requestGovernanceTask(
        graphRule('afterBodyEdit'),
        signal,
      );
      expect(afterBodyEdit).toMatchObject({
        dataVersion: first.dataVersion,
        kind: 'skip',
      });

      // cache: false always executes; matching clientHasVersion omits payload.
      const uncached = await service.requestGovernanceTask(
        {
          ...graphRule('uncached'),
          cache: false,
          clientHasVersion: first.dataVersion,
        },
        signal,
      );
      expect(uncached).toMatchObject({
        versions: first.versions,
        dataVersion: first.dataVersion,
        kind: 'execute',
        reuseClientData: true,
      });

      // region-file-owners reports 0 (missing), 1 (a/index.ts), and 2 (shared.d.ts).
      const ownersReply = await service.readGovernanceData(
        { kind: 'region-file-owners', checkId: 'ownersReply' },
        signal,
      );
      const owners = (ownersReply.payload as RegionFileOwnersData).ownersByFile;
      expect(owners[workspace.file('missing.ts')]).toBeUndefined();
      expect(owners[workspace.file('a', 'index.ts')]).toEqual([
        workspace.file('a', 'tsconfig.json'),
      ]);
      expect(owners[workspace.file('shared.d.ts')]).toEqual([
        workspace.file('a', 'tsconfig.json'),
        workspace.file('b', 'tsconfig.json'),
      ]);
    });

    it('watches local and symlinked workspace extends bases, skips node_modules, and watches ancestor for missing extends', () => {
      const workspace = createWorkspace({
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: { strict: true },
        }),
        'packages/tsconfig-shared/base.json': JSON.stringify({
          compilerOptions: { strict: true },
        }),
        'node_modules/@ext/tsconfig/base.json': JSON.stringify({
          compilerOptions: { strict: true },
        }),
        'packages/app/tsconfig.json': JSON.stringify({ files: [] }),
      });
      mkdirSync(workspace.file('node_modules', '@ws'), { recursive: true });
      symlinkSync(
        workspace.file('packages', 'tsconfig-shared'),
        workspace.file('node_modules', '@ws', 'tsconfig-shared'),
        'junction',
      );
      const session = new WorkspaceSession();
      cleanups.push(() => session.close());

      const dependent = workspace.file('packages', 'app', 'tsconfig.json');
      const rootBase = workspace.file('tsconfig.base.json');
      const linkedWorkspaceBase = workspace.file(
        'node_modules',
        '@ws',
        'tsconfig-shared',
        'base.json',
      );
      const realWorkspaceBase = workspace.file(
        'packages',
        'tsconfig-shared',
        'base.json',
      );
      const externalBase = workspace.file(
        'node_modules',
        '@ext',
        'tsconfig',
        'base.json',
      );
      const missingBase = workspace.file('future', 'nested', 'base.json');

      session.observeExtendedConfigs(
        dependent,
        [rootBase, linkedWorkspaceBase, externalBase],
        [missingBase],
      );

      expect(session.getExtendedDependents(rootBase)).toEqual([dependent]);
      expect(session.getExtendedDependents(realWorkspaceBase)).toEqual([
        dependent,
      ]);
      expect(session.getExtendedDependents(externalBase)).toEqual([]);
      const watched = session.watchedDirectories();
      expect(watched).not.toContain(
        workspace.file('node_modules', '@ext', 'tsconfig'),
      );
      expect(watched).toContain(workspace.file('packages', 'tsconfig-shared'));
      expect(watched).toContain(workspace.root);

      // Editing a watched base propagates invalidation to its dependent.
      const before = session.changes.version;
      session.recordChange(realWorkspaceBase);
      expect(session.changes.since(before).files).toContain(dependent);
    });

    it('rejects stale ok report when file mutates between request and report (ABA guard)', async () => {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['src/index.ts'],
        }),
        'src/index.ts': 'export const x = 1;\n',
      });
      const config = makeConfig(workspace.root, {
        regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
      });
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
      vi.spyOn(session, 'recordChange').mockImplementation(() => {});
      await service.bindWorkspace(
        {
          config: transferConfig(config)!,
          configHash: 'h1',
          rootDir: workspace.root,
        },
        signal,
      );
      service.admitCommand(vi.fn());
      const request = await service.requestGovernanceTask(
        graphRule('request'),
        signal,
      );
      expect(request.kind).toBe('execute');

      // Mutate file before reporting ok (even without watcher event, stat stamp catches it).
      const future = new Date(Date.now() + 5000);
      workspace.write(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: tsOptions({ noUnusedLocals: true }),
          files: ['src/index.ts'],
        }),
      );
      utimesSync(workspace.file('tsconfig.json'), future, future);

      expect(
        service.reportGovernanceTask(graphSuccess('request', request)),
      ).toBe(false);
      expect(service.status().taskMemoSize).toBe(0);
    });

    async function graphPair(overrides: Partial<ResolvedLiminaConfig> = {}) {
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './a' }, { path: './b' }],
        }),
        'a/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'b/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
        }),
        'a/index.ts': 'export const a = 1;\n',
        'b/index.ts': 'export const b = 2;\n',
      });
      const activeConfig = makeConfig(workspace.root, {
        cache: undefined,
        regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
        ...overrides,
      });
      const config = transferConfig(activeConfig)!;
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
      await service.bindWorkspace(
        { config, configHash: 'graph', rootDir: workspace.root },
        signal,
      );
      const request = {
        cache: true,
        dependencies: ['derived-reference-graph'],
        subtaskId: 'graph:project-references',
        taskId: 'graph:check',
      } as const;
      return {
        activeConfig,
        config,
        request,
        service,
        session,
        signal,
        workspace,
      };
    }

    it('updates resident Proof coverage when a solution stops reaching an auto-excluded output producer', async () => {
      const { service, session, signal, workspace } = await graphPair({
        regions: { checkers: { auto: { exclude: ['b/tsconfig.json'] } } },
      });
      observeFixtureWrites(session, workspace);
      workspace.write(
        'b/tsconfig.json',
        JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['index.ts'],
          liminaOptions: { outputs: { outDir: '../product' } },
        }),
      );
      workspace.write('product/free.ts', 'export const free = 1;\n');
      const solution = readFileSync(workspace.file('tsconfig.json'), 'utf8');
      const coverage = (id: string) =>
        service.requestGovernanceTask(coverageRule(id), signal);
      const covered = { kind: 'execute', payload: { files: 2, gaps: [] } };
      expect(await coverage('initial')).toMatchObject(covered);

      workspace.write(
        'tsconfig.json',
        JSON.stringify({
          files: [],
          references: [{ path: './a' }],
        }),
      );
      expect(await coverage('dropped')).toMatchObject({
        kind: 'execute',
        payload: {
          files: 3,
          gaps: [
            { file: workspace.file('b/index.ts') },
            { file: workspace.file('product/free.ts') },
          ],
        },
      });

      workspace.write('tsconfig.json', solution);
      expect(await coverage('restored')).toMatchObject(covered);
    });

    async function readKnipPackages(
      service: DaemonComputeService,
      signal: AbortSignal,
      checkId: string,
    ) {
      const { payload: manifest } = await service.readGovernanceData(
        { checkId, kind: 'source-projects-manifest', cache: true },
        signal,
      );
      if (!('projects' in manifest))
        throw new Error('Missing Source directory.');
      const { graphVersion } = manifest;
      const { payload } = await service.readGovernanceData(
        { checkId, kind: 'source-knip-packages', graphVersion, cache: true },
        signal,
      );
      if (!('pendingPackages' in payload))
        throw new Error('Missing Knip package selection.');
      const report = {
        checkId,
        graphVersion,
        completed: payload.pendingPackages.map(({ packageDirectory }) => ({
          checks: 1,
          packageDirectory,
        })),
        cacheRefreshed: payload.pendingPackages.map(
          (item) => item.packageDirectory,
        ),
      };
      return { graphVersion, payload, report };
    }

    it('rejects conflicting output ownership before dropping a member from a warm Knip plan', async () => {
      const { service, session, signal, workspace } = await graphPair({
        source: { knip: true },
      });
      observeFixtureWrites(session, workspace);
      const leaf = { compilerOptions: tsOptions(), files: ['index.ts'] };
      workspace.write('product/manual.ts', 'export const manual = 1;\n');
      workspace.write(
        'a/tsconfig.json',
        JSON.stringify({
          ...leaf,
          files: ['index.ts', '../product/manual.ts'],
        }),
      );
      const queryKnip = async (checkId: string, shouldComplete = true) => {
        service.admitCommand(vi.fn());
        const { graphVersion, payload, report } = await readKnipPackages(
          service,
          signal,
          checkId,
        );
        const modules = [];
        for (const pending of payload.pendingPackages) {
          const { payload: filesPayload } = await service.readGovernanceData(
            {
              checkId,
              kind: 'source-knip-package-files',
              graphVersion,
              packageDirectory: pending.packageDirectory,
            },
            signal,
          );
          if (!('packageDirectory' in filesPayload))
            throw new Error('Missing Knip package files.');
          if (filesPayload.ownerModuleSet !== undefined) {
            modules.push(filesPayload.ownerModuleSet);
          }
        }
        if (shouldComplete && payload.pendingPackages.length > 0) {
          expect(service.reportKnipPackages(report)).toBe(true);
        }
        publishCommand(service);
        return {
          modules,
          pendingPackages: payload.pendingPackages,
          reusedPackages: payload.reusedPackages,
        };
      };
      const initial = await queryKnip('initial');
      const owned = [
        workspace.file('a/index.ts'),
        workspace.file('b/index.ts'),
      ];
      expect(initial.pendingPackages).toHaveLength(1);
      expect(initial.modules).toMatchObject([
        { files: [...owned, workspace.file('product/manual.ts')] },
      ]);
      expect(await queryKnip('warm')).toMatchObject({
        pendingPackages: [],
        reusedPackages: 1,
        modules: [],
      });

      workspace.write(
        'b/tsconfig.json',
        JSON.stringify({
          ...leaf,
          liminaOptions: { outputs: { outDir: '../product' } },
        }),
      );
      await expect(queryKnip('conflict')).rejects.toMatchObject({
        issues: [
          {
            code: LIMINA_CHECK_ISSUE_CODES.graphSourcePackageScopeMismatch,
            reason: expect.stringContaining('output directory'),
          },
        ],
      });
      service.endCommand(false);

      workspace.write('a/tsconfig.json', JSON.stringify(leaf));
      expect(await queryKnip('fixed')).toMatchObject({
        pendingPackages: [
          { packageDirectory: workspace.root, clearKnipCache: true },
        ],
        modules: [{ files: owned }],
      });
    });

    it.each([false, true])(
      'never attaches fresh stamps to a stale prepared graph without watcher notification (force %s)',
      async (isForced) => {
        const { config, request, service, session, signal, workspace } =
          await graphPair();
        vi.spyOn(session, 'recordChange').mockImplementation(() => {});
        const { snapshotId } = await service.prepare(
          {
            canPublish: false,
            config,
            force: isForced,
            profile: false,
            purpose: 'complete',
            subscriptionCapabilities: ['graph:check'],
          },
          signal,
        );
        workspace.write(
          'a/index.ts',
          "export { b as a } from '../b/index.js';\n",
        );
        await expect(
          service.requestGovernanceTask(
            { ...request, requestId: 'stale', checkId: 'stale', snapshotId },
            signal,
          ),
        ).rejects.toBeInstanceOf(AnalysisInputDriftError);
        service.releaseSnapshot(snapshotId, true);
        const fresh = await service.requestGovernanceTask(
          { ...request, requestId: 'fresh', checkId: 'fresh' },
          signal,
        );
        expect(fresh).toMatchObject({
          kind: 'execute',
          payload: {
            edges: [
              {
                from: workspace.file('a/tsconfig.json'),
                to: workspace.file('b/tsconfig.json'),
              },
            ],
          },
        });
      },
    );

    async function sourcePair(options: { cache?: false } = {}) {
      const pair = await graphPair(options);
      const { service, session, workspace, signal } = pair;
      observeFixtureWrites(session, workspace);
      const a = workspace.file('a', 'tsconfig.json');
      const b = workspace.file('b', 'tsconfig.json');
      const open = async (checkId: string) => {
        service.admitCommand(vi.fn());
        const { payload } = await service.readGovernanceData(
          {
            checkId,
            kind: 'source-projects-manifest',
            cache: true,
          },
          signal,
        );
        if (!('projects' in payload))
          throw new Error('Missing Source directory.');
        expect(payload.projects.map((project) => project.target)).toEqual([
          a,
          b,
        ]);
        const graphVersion = payload.graphVersion;
        return {
          page: {
            kind: 'source-project-facts',
            checkId,
            graphVersion,
            includeImports: true,
            targets: [a],
          } as const,
          rule: {
            cache: true,
            checkId,
            graphVersion,
            taskId: 'source:check',
            subtaskId: 'source:import-authority',
            target: a,
            requestId: `${checkId}-a`,
            dependencies: [
              'source-import-policy',
              'source-project-context',
              'source-project-facts',
            ],
          } as const,
        };
      };
      return { ...pair, a, b, open };
    }

    it('profiles distinct Source projects across overlapping pages and repeated reads', async () => {
      const { service, signal, open, a, b, workspace } = await sourcePair();
      const collector = new DaemonGovernanceCollector(workspace.root);
      await runWithDaemonGovernanceCollector(collector, async () => {
        const { page } = await open('profile-pages');
        await service.readGovernanceData(page, signal);
        await service.readGovernanceData({ ...page, targets: [a, b] }, signal);
        await service.readGovernanceData(page, signal);
        publishCommand(service);
      });
      const facts = collector
        .snapshot()
        .dataStructures.find((entry) => entry.kind === 'source-project-facts');
      expect(facts).toMatchObject({
        status: 'initial',
        sliceDiff: { added: 2, retained: 0, total: 2 },
        factCollection: {
          total: 2,
          visited: 2,
          collected: 2,
          reused: 0,
          adopted: 0,
        },
      });
    });

    it('collects only requested Source nodes, preserves complete project boundaries and rejects stale reads', async () => {
      const { service, signal, open, a, b } = await sourcePair();
      const { page, rule } = await open('first');
      expect(service.status().governance.collected).toBe(0);
      const read = (overrides: Partial<typeof page> = {}) =>
        service.readGovernanceData({ ...page, ...overrides }, signal);
      await expect(
        read({ graphVersion: page.graphVersion + 1 }),
      ).rejects.toThrow('Stale source graph');
      await expect(
        service.readGovernanceData({ ...page, targets: [a, a] }, signal),
      ).rejects.toThrow('Invalid source fact page');
      await expect(
        service.readGovernanceData(
          { ...page, targets: [a, `${a}.missing`] },
          signal,
        ),
      ).rejects.toThrow('Unknown source graph node');
      await expect(
        service.readGovernanceData({ ...page, snapshotId: 'other' }, signal),
      ).rejects.toThrow('Mismatched governance read');
      expect(service.status().governance.collected).toBe(0);
      const { payload } = await read();
      if (!('rows' in payload)) throw new Error('Missing project facts.');
      expect(payload.rows.map((row) => row.target)).toEqual([a]);
      expect(service.status().governance.collected).toBe(1);
      expect((await read()).payload).toEqual(payload);
      expect(service.status().governance.collected).toBe(1);
      const first = await service.requestGovernanceTask(rule, signal);
      expect(first).toMatchObject({
        kind: 'execute',
        dataVersion: payload.rows[0]!.factsDigest,
      });
      expect(first).not.toHaveProperty('payload');
      const second = await service.requestGovernanceTask(
        { ...rule, target: b, requestId: 'first-b' },
        signal,
      );
      expect(second.kind).toBe('execute');
      expect(service.status().governance.collected).toBe(2);
      expect(
        service.reportGovernanceTask({
          ...rule,
          requestId: 'first-b',
          versions: first.versions,
          status: 'ok',
          summary: { checks: 0, counts: { importFiles: 0 } },
        }),
      ).toBe(false);
      publishCommand(service);
      expect(service.status().taskMemoSize).toBe(0);
      const next = await open('second');
      await expect(read()).rejects.toThrow('Unknown source read');
      expect(
        (await service.requestGovernanceTask(next.rule, signal)).kind,
      ).toBe('execute');
      service.endCommand(false);
    });

    it('keeps the full resolution boundary when a later command first reads the other Source project', async () => {
      const { service, signal, open, b, workspace } = await sourcePair();
      const first = await open('only-a');
      await service.readGovernanceData(first.page, signal);
      expect(service.status().governance.collected).toBe(1);
      publishCommand(service);

      workspace.write('b/index.ts', "export { a } from '../a/index.js';\n");
      const next = await open('only-b');
      const { payload } = await service.readGovernanceData(
        { ...next.page, targets: [b] },
        signal,
      );
      if (!('rows' in payload)) throw new Error('Missing project facts.');
      expect(payload.rows).toMatchObject([
        {
          target: b,
          imports: [
            {
              importRecord: { specifier: '../a/index.js' },
              resolvedFilePath: workspace.file('a/index.ts'),
            },
          ],
        },
      ]);
      expect(service.status().governance.collected).toBe(2);
      publishCommand(service);
      expect(service.status().taskMemoSize).toBe(0);
    });

    it('cannot opt a Source request back into a globally disabled cache', async () => {
      const { service, signal, open } = await sourcePair({ cache: false });
      const { rule } = await open('off');
      const result = await service.requestGovernanceTask(rule, signal);
      expect(result.kind).toBe('execute');
      expect(
        service.reportGovernanceTask({
          ...rule,
          versions: result.versions,
          status: 'ok',
          summary: { checks: 0, counts: { importFiles: 0 } },
        }),
      ).toBe(false);
      publishCommand(service);
      expect(service.status().taskMemoSize).toBe(0);
    });

    it('settles Source verdicts per request, unordered dependency set and canonical target', async () => {
      const { service, signal, open, a, b } = await sourcePair();
      const send = (request: RequestGovernanceTask) =>
        service.requestGovernanceTask(request, signal);
      const { rule } = await open('T1');
      const requiredKinds = rule.dependencies;
      for (const dependencies of [
        requiredKinds.slice(1),
        [...requiredKinds, ...requiredKinds],
        [...requiredKinds, 'proof-coverage' as const],
      ]) {
        await expect(send({ ...rule, dependencies })).rejects.toThrow(
          'Invalid source rule subscription',
        );
      }
      await expect(send({ ...rule, target: undefined })).rejects.toThrow(
        'Invalid source rule subscription',
      );
      await expect(send({ ...rule, graphVersion: 0 })).rejects.toThrow(
        'Stale source graph',
      );
      const first = await send(rule);
      expect(first.kind).toBe('execute');
      expect(first.versions.map(({ kind, target }) => [kind, target])).toEqual([
        ['source-import-policy', undefined],
        ['source-project-context', a],
        ['source-project-facts', a],
      ]);
      await expect(send(rule)).rejects.toThrow(
        'Duplicate governance request ID',
      );
      const summary = { checks: 1, counts: { importFiles: 1 } };
      const ok = {
        ...rule,
        versions: first.versions,
        status: 'ok' as const,
        summary,
      };
      expect(service.reportGovernanceTask({ ...ok, target: b })).toBe(false);
      expect(
        service.reportGovernanceTask({ ...ok, versions: ok.versions.slice(1) }),
      ).toBe(false);
      expect(service.reportGovernanceTask(ok)).toBe(true);
      expect(service.reportGovernanceTask(ok)).toBe(false);
      const other = { ...rule, requestId: 'T1-b', target: b };
      const failed = await send(other);
      expect(
        service.reportGovernanceTask({
          ...other,
          versions: failed.versions,
          status: 'error',
        }),
      ).toBe(true);
      publishCommand(service);
      expect(service.status().taskMemoSize).toBe(1);

      const { rule: second } = await open('T2');
      expect(
        await send({ ...second, dependencies: requiredKinds.toReversed() }),
      ).toMatchObject({ kind: 'skip', summary });
      expect(
        (await send({ ...second, requestId: 'T2-b', target: b })).kind,
      ).toBe('execute');
      const extra = {
        ...second,
        requestId: 'plus',
        dependencies: [...requiredKinds, 'source-project-ownership'] as const,
      };
      const added = await send(extra);
      expect(added.kind).toBe('execute');
      expect(
        service.reportGovernanceTask({
          ...extra,
          versions: added.versions,
          status: 'ok',
          summary,
        }),
      ).toBe(true);
      publishCommand(service);

      const { rule: third } = await open('T3');
      expect(
        (await send({ ...third, dependencies: extra.dependencies })).kind,
      ).toBe('skip');
      expect((await send({ ...third, requestId: 'minus' })).kind).toBe(
        'execute',
      );
      const forced = {
        ...third,
        requestId: 'forced',
        cache: false,
        dependencies: extra.dependencies,
      };
      const miss = await send(forced);
      expect(miss.kind).toBe('execute');
      expect(
        service.reportGovernanceTask({
          ...forced,
          versions: miss.versions,
          status: 'error',
        }),
      ).toBe(true);
      publishCommand(service);
      const { rule: retry } = await open('T4');
      expect(
        (await send({ ...retry, dependencies: extra.dependencies })).kind,
      ).toBe('execute');
      const uncached = { ...retry, requestId: 'uncached', cache: false };
      const off = await send(uncached);
      expect(
        service.reportGovernanceTask({
          ...uncached,
          versions: off.versions,
          status: 'ok',
          summary,
        }),
      ).toBe(false);
      publishCommand(service);
      expect(service.status().taskMemoSize).toBe(0);
    });

    it('traces discarded Source receipts separately from published writes and evictions', async () => {
      const { service, signal, open, workspace, b } = await sourcePair();
      const trace = new IncrementalTrace(randomUUID(), workspace.root);
      const issue = async (rule: RequestGovernanceTask) => {
        const request = { ...rule, requestId: randomUUID() };
        const reply = await service.requestGovernanceTask(request, signal);
        expect(reply.kind).toBe('execute');
        return {
          ...request,
          versions: reply.versions,
          status: 'ok',
          summary: { checks: 0, counts: { importFiles: 0 } },
        } as const;
      };
      const events = () => trace.drain().events.map(({ event }) => event);
      await runWithIncrementalTrace(trace, async () => {
        const { rule } = await open('replaced');
        const first = await issue(rule);
        expect(service.reportGovernanceTask({ ...first, target: b })).toBe(
          false,
        );
        expect(service.reportGovernanceTask(first)).toBe(true);
        const replacement = await issue(rule);
        expect(service.reportGovernanceTask(replacement)).toBe(true);
        expect(service.beginFinish()).toBe(true);
        service.endCommand(false);
        const rejected = events();
        expect(
          rejected.filter((event) => event.kind === 'memo-report'),
        ).toMatchObject([
          {
            request: first.requestId,
            target: 'a/tsconfig.json',
            accepted: false,
            reason: 'target',
          },
          { request: first.requestId, accepted: true, pending: 'write' },
          { request: replacement.requestId, accepted: true, pending: 'write' },
        ]);
        expect(
          rejected.filter((event) => event.kind === 'memo-publication'),
        ).toMatchObject([
          { request: first.requestId, action: 'discard', reason: 'superseded' },
          {
            request: replacement.requestId,
            action: 'discard',
            reason: 'unpublished',
          },
        ]);

        const aborted = await issue((await open('interrupted')).rule);
        expect(service.reportGovernanceTask(aborted)).toBe(true);
        runWithIncrementalTrace(undefined, () =>
          workspace.write('b/index.ts', 'export const b = 3;\n'),
        );
        expect(service.beginFinish()).toBe(false);
        service.endCommand(false);
        expect(
          events().filter((event) => event.kind === 'memo-publication'),
        ).toMatchObject([
          { request: aborted.requestId, action: 'discard', reason: 'aborted' },
        ]);

        const written = await issue((await open('published')).rule);
        expect(service.reportGovernanceTask(written)).toBe(true);
        publishCommand(service);
        const forced = await issue({
          ...(await open('error')).rule,
          cache: false,
        });
        expect(
          service.reportGovernanceTask({ ...forced, status: 'error' }),
        ).toBe(true);
        publishCommand(service);
        expect(
          events().filter((event) => event.kind === 'memo-publication'),
        ).toMatchObject([
          { request: written.requestId, action: 'write' },
          { request: forced.requestId, action: 'evict' },
        ]);
        expect(service.status().taskMemoSize).toBe(0);
      });
    });

    it('drops provisional project receipts on region edits while keeping analysis available to the next command', async () => {
      const { service, signal, open, workspace } = await sourcePair();
      const { rule } = await open('before');
      const first = await service.requestGovernanceTask(rule, signal);
      const receipt = {
        ...rule,
        versions: first.versions,
        status: 'ok' as const,
        summary: { checks: 0, counts: { importFiles: 0 } },
      };
      expect(service.reportGovernanceTask(receipt)).toBe(true);
      workspace.write('b/index.ts', 'export const b = 3;\n');
      expect(service.beginFinish()).toBe(false);
      service.endCommand(false);
      const next = await open('after');
      const result = await service.requestGovernanceTask(next.rule, signal);
      expect(result).toMatchObject({
        kind: 'execute',
        versions: first.versions,
      });
      expect(service.reportGovernanceTask(receipt)).toBe(false);
      service.endCommand(false);
    });

    it('rechecks a subscribed graph after the journal evicts a changed input', async () => {
      const { request, service, session, signal, workspace } =
        await graphPair();
      observeFixtureWrites(session, workspace);
      service.admitCommand(vi.fn());
      const first = await service.requestGovernanceTask(
        { ...request, requestId: 'original', checkId: 'original' },
        signal,
      );
      expect(
        service.reportGovernanceTask({
          ...request,
          requestId: 'original',
          versions: first.versions,
          status: 'ok',
          summary: { checks: 0, projects: 2 },
        }),
      ).toBe(true);
      publishCommand(service);
      const start = session.changes.version;
      workspace.write(
        'a/index.ts',
        "export { b as a } from '../b/index.js';\n",
      );
      for (let index = 0; index < 4096; index++) {
        session.changes.record(
          workspace.file('other', String(index)),
          'updated',
        );
      }
      const changes = session.changes.since(start);
      expect(changes.overflow).toBe(true);
      expect(changes.files).not.toContain(workspace.file('a/index.ts'));

      service.admitCommand(vi.fn());
      const next = await service.requestGovernanceTask(
        { ...request, requestId: 'after-overflow', checkId: 'after-overflow' },
        signal,
      );
      expect(next).toMatchObject({
        kind: 'execute',
        payload: {
          edges: [
            {
              from: workspace.file('a/tsconfig.json'),
              to: workspace.file('b/tsconfig.json'),
            },
          ],
        },
      });
      expect(next.versions[0]!.commitId).toBeGreaterThan(
        first.versions[0]!.commitId,
      );
      service.endCommand(false);
    });

    it.each(['edited', 'retired'])(
      'rejects a late candidate from a command that was %s without replacing the last good graph',
      async (cause) => {
        const { config, request, service, session, signal, workspace } =
          await graphPair();
        observeFixtureWrites(session, workspace);
        service.admitCommand(vi.fn());
        const first = await service.requestGovernanceTask(
          { ...request, requestId: 'first', checkId: 'first' },
          signal,
        );
        publishCommand(service);
        workspace.write(
          'a/index.ts',
          "export { b as a } from '../b/index.js';\n",
        );
        const notify = vi.fn();
        service.admitCommand(notify);
        const { snapshotId } = await service.prepare(
          {
            canPublish: false,
            config,
            force: false,
            profile: false,
            purpose: 'complete',
            subscriptionCapabilities: ['graph:check'],
          },
          signal,
        );
        const lookup =
          LiminaPreflightManager.prototype.ensureWorkspaceLookupIndex;
        vi.spyOn(
          LiminaPreflightManager.prototype,
          'ensureWorkspaceLookupIndex',
        ).mockImplementationOnce(async function (this: LiminaPreflightManager) {
          const index = await lookup.call(this);
          if (cause === 'edited') workspace.write('a/extra.ts', 'export {};\n');
          else service.endCommand(false);
          return index;
        });
        await expect(
          service.requestGovernanceTask(
            { ...request, requestId: 'late', checkId: 'late', snapshotId },
            signal,
          ),
        ).rejects.toBeInstanceOf(AnalysisInputDriftError);
        expect(notify).toHaveBeenCalledTimes(cause === 'edited' ? 1 : 0);
        service.releaseSnapshot(snapshotId, true);
        service.endCommand(false);

        workspace.write('a/index.ts', 'export const a = 1;\n');
        service.admitCommand(vi.fn());
        const restored = await service.requestGovernanceTask(
          { ...request, requestId: 'restored', checkId: 'restored' },
          signal,
        );
        expect(restored).toMatchObject({
          kind: 'execute',
          versions: first.versions,
          dataVersion: first.dataVersion,
        });
        service.endCommand(false);
      },
    );

    it('keeps the graph checkpoint when a later edit aborts pending receipts, then admits the queued client at its own version', async () => {
      const { request, service, session, signal, workspace } =
        await graphPair();
      observeFixtureWrites(session, workspace);
      const notify = vi.fn();
      const read = (checkId: string) =>
        service.requestGovernanceTask(
          { ...request, checkId, requestId: checkId },
          signal,
        );
      const receipt = (
        checkId: string,
        reply: Awaited<ReturnType<typeof read>>,
      ) =>
        ({
          requestId: checkId,
          versions: reply.versions,
          status: 'ok',
          subtaskId: request.subtaskId,
          summary: { checks: 0, projects: 2 },
          taskId: request.taskId,
        }) as const;

      workspace.write('a/index.ts', 'export const a = 10;\n');
      workspace.write('b/index.ts', 'export const b = 11;\n');
      const admitted = session.changes.version;
      service.admitCommand(notify);
      const first = await read('T1');
      expect(service.reportGovernanceTask(receipt('T1', first))).toBe(true);
      expect(service.status().taskMemoSize).toBe(0);
      workspace.write('a/index.ts', 'export const a = 12;\n');
      workspace.write('a/index.ts', 'export const a = 13;\n');
      expect(notify.mock.calls).toEqual([[['a/index.ts']]]);
      expect(service.beginFinish()).toBe(false);
      service.endCommand(true);
      expect(service.status().taskMemoSize).toBe(0);
      expect(session.changes.since(admitted).files).toEqual([
        workspace.file('a/index.ts'),
      ]);

      service.admitCommand(notify);
      const changes = vi.spyOn(session.changes, 'since');
      const next = await read('T3');
      expect(changes).toHaveBeenCalledWith(admitted);
      expect(next).toMatchObject({ kind: 'execute', versions: first.versions });
      expect(service.reportGovernanceTask(receipt('T1', first))).toBe(false);
      expect(service.reportGovernanceTask(receipt('T3', next))).toBe(true);
      expect(service.beginFinish()).toBe(true);
      expect(service.beginFinish()).toBe(false);
      expect(service.status().taskMemoSize).toBe(0);
      workspace.write(
        'a/index.ts',
        "export { b as a } from '../b/index.js';\n",
      );
      expect(notify).toHaveBeenCalledTimes(1);
      service.endCommand(true);
      expect(service.status().taskMemoSize).toBe(1);

      service.admitCommand(notify);
      const last = await read('T2');
      expect(last.kind).toBe('execute');
      expect(last.versions[0]!.commitId).toBeGreaterThan(
        next.versions[0]!.commitId,
      );
      service.endCommand(false);
    });

    it('counts exact inputs before the first region index and rejects managed outputs and installed paths', async () => {
      const { service, session, signal, workspace } = await graphPair();
      const record = manualChanges(session);
      const notify = vi.fn();
      service.admitCommand(notify);
      session.observePaths([workspace.file('a/index.ts')]);
      record(workspace.file('a/index.ts'));
      await service.validateWorkspace(signal);
      expect(notify.mock.calls).toEqual([[['a/index.ts']]]);
      expect(service.beginFinish()).toBe(false);
      service.endCommand(false);

      const start = session.changes.version;
      service.admitCommand(notify);
      const output = workspace.file(
        '.limina/dts/checkers/tsc/a/generated.d.ts',
      );
      const external = workspace.file('node_modules/external/index.d.ts');
      session.observePaths([output]);
      record(output);
      record(external);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(session.changes.since(start).files).toEqual([]);
      record(workspace.file('a/input.d.ts'));
      expect(notify).toHaveBeenLastCalledWith(['a/input.d.ts']);
      service.endCommand(false);
    });

    it('classifies region edits when graph export is the first command', async () => {
      const { service, session, signal, workspace, config } = await graphPair();
      const record = manualChanges(session);
      const notify = vi.fn();
      service.admitCommand(notify);
      await service.prepare(
        {
          canPublish: false,
          config,
          force: false,
          profile: false,
          purpose: 'complete',
          needGraphExport: { view: 'source' },
          subscriptionCapabilities: ['dependency-graph'],
        },
        signal,
      );
      record(workspace.file('a/index.ts'));
      expect(notify.mock.calls).toEqual([[['a/index.ts']]]);
      expect(service.beginFinish()).toBe(false);
      service.endCommand(false);
    });

    it('ignores unrelated export JSON and delayed directory events, then stops on a source edit', async () => {
      const edited = 'reports/dag/source.ts';
      const { service, session, signal, workspace } = await graphPair();
      const record = manualChanges(session);
      const notify = vi.fn();
      service.admitCommand(notify);
      await service.validateWorkspace(signal);
      expect(service.beginFinish()).toBe(true);
      const directory = workspace.file('reports');
      const created = await mkdir(workspace.file('reports/dag'), {
        recursive: true,
      });
      const output = workspace.write('reports/dag/export.json', '{}');
      const exported = graphExportPaths(output, created);
      expect(exported).toEqual([output, directory]);
      service.endCommand(true, exported);
      // A completed structural refresh installs the new source directory.
      record(directory, 'directory');
      await service.validateWorkspace(signal);

      service.admitCommand(notify);
      const start = session.changes.version;
      record(directory, 'unknown');
      record(output);
      record(workspace.write('reports/dag/export.json', '{"updated":true}'));
      expect(session.changes.since(start).files).toEqual([directory]);
      expect(notify).not.toHaveBeenCalled();
      record(workspace.write(edited, '/* user edit */'));
      expect(notify.mock.calls).toEqual([[[edited]]]);
      expect(service.beginFinish()).toBe(false);
      service.endCommand(false);
    });

    it('aborts on changed metadata for the last graph export directory', async () => {
      const { service, session, signal, workspace } = await graphPair();
      const record = manualChanges(session);
      const notify = vi.fn();
      service.admitCommand(notify);
      await service.validateWorkspace(signal);
      expect(service.beginFinish()).toBe(true);
      const directory = workspace.file('reports');
      const output = workspace.write('reports/dag/export.json', '{}');
      service.endCommand(true, [output, directory]);
      record(directory, 'directory');
      await service.validateWorkspace(signal);

      service.admitCommand(notify);
      utimesSync(directory, 1, 1);
      record(directory, 'unknown');
      expect(notify.mock.calls).toEqual([[['reports']]]);
      expect(service.beginFinish()).toBe(false);
      service.endCommand(false);
    });

    it.each(['missing-approval', 'disconnect', 'failed-publication'] as const)(
      'never settles an unpublished success on %s',
      async (ending) => {
        const { request, service, session, signal, workspace } =
          await graphPair();
        observeFixtureWrites(session, workspace);
        service.admitCommand(vi.fn());
        const reply = await service.requestGovernanceTask(
          { ...request, requestId: 'first', checkId: 'first' },
          signal,
        );
        const receipt = {
          taskId: request.taskId,
          subtaskId: request.subtaskId,
          requestId: 'first',
          versions: reply.versions,
          status: 'ok',
          summary: { checks: 0, projects: 2 },
        } as const;
        expect(service.reportGovernanceTask(receipt)).toBe(true);
        if (ending === 'failed-publication')
          expect(service.beginFinish()).toBe(true);
        service.endCommand(ending === 'missing-approval');
        expect(service.reportGovernanceTask(receipt)).toBe(false);
        expect(service.status().taskMemoSize).toBe(0);
        service.admitCommand(vi.fn());
        const retry = await service.requestGovernanceTask(
          { ...request, requestId: 'retry', checkId: 'retry' },
          signal,
        );
        expect(retry).toMatchObject({
          kind: 'execute',
          versions: reply.versions,
        });
        service.endCommand(false);
      },
    );

    it('reports the first stale Graph stamp when a change precedes watcher delivery', async () => {
      const { request, service, signal, workspace } = await graphPair();
      const trace = new IncrementalTrace(randomUUID(), workspace.root);
      const requestId = randomUUID();
      await runWithIncrementalTrace(trace, async () => {
        service.admitCommand(vi.fn());
        const read = await service.requestGovernanceTask(
          { ...request, checkId: 'delayed', requestId },
          signal,
        );
        workspace.write(
          'a/index.ts',
          "export { b as a } from '../b/index.js';\n",
        );
        expect(
          service.reportGovernanceTask({
            ...request,
            requestId,
            status: 'ok',
            versions: read.versions,
            summary: { checks: 0, projects: 2 },
          }),
        ).toBe(false);
        service.endCommand(false);
      });
      expect(
        trace
          .drain()
          .events.map(({ event }) => event)
          .filter((event) => 'request' in event && event.request === requestId),
      ).toMatchObject([
        { kind: 'memo', decision: 'execute' },
        {
          kind: 'governance-validation',
          projection: 'derived-reference-graph',
          purpose: 'receipt',
          outcome: 'stamps-changed',
          file: 'a/index.ts',
        },
        {
          kind: 'memo-report',
          accepted: false,
          reason: 'stale-inputs',
          pending: 'unchanged',
        },
      ]);
      expect(service.status().taskMemoSize).toBe(0);
    });

    it('matches Graph receipts to an issued rule and a commit even when the projection changes back', async () => {
      const { request, service, session, signal, workspace } =
        await graphPair();
      observeFixtureWrites(session, workspace);
      const read = (checkId: string) =>
        service.requestGovernanceTask(
          { ...request, checkId, requestId: checkId },
          signal,
        );
      const notify = vi.fn();
      service.admitCommand(notify);
      const before = await read('first');
      expect(notify).not.toHaveBeenCalled();
      const receipt = {
        requestId: 'first',
        versions: before.versions,
        status: 'ok',
        subtaskId: request.subtaskId,
        summary: { checks: 0, projects: 2 },
        taskId: request.taskId,
      } as const;
      expect(
        service.reportGovernanceTask({ ...receipt, subtaskId: 'graph:routes' }),
      ).toBe(false);
      expect(
        service.reportGovernanceTask({
          ...receipt,
          versions: [{ ...before.versions[0]!, commitId: -1 }],
        }),
      ).toBe(false);
      expect(service.reportGovernanceTask(receipt)).toBe(true);
      expect(service.reportGovernanceTask(receipt)).toBe(false);
      publishCommand(service);
      await expect(
        service.requestGovernanceTask(
          {
            ...request,
            requestId: 'missing',
            checkId: 'missing',
            dependencies: [],
          },
          signal,
        ),
      ).rejects.toThrow('Invalid graph rule subscription');
      await expect(
        service.requestGovernanceTask(
          {
            ...request,
            requestId: 'extra',
            checkId: 'extra',
            dependencies: [
              'derived-reference-graph',
              'source-project-ownership',
            ],
          },
          signal,
        ),
      ).rejects.toThrow('Invalid graph rule subscription');
      workspace.write(
        'a/index.ts',
        "export { b as a } from '../b/index.js';\n",
      );
      const changed = await read('second');
      expect(changed.dataVersion).not.toBe(before.dataVersion);
      expect(changed.versions[0]!.commitId).toBeGreaterThan(
        before.versions[0]!.commitId,
      );
      workspace.write('a/index.ts', 'export const a = 1;\n');
      service.admitCommand(vi.fn());
      const restored = await read('third');
      expect(restored).toMatchObject({
        kind: 'execute',
        dataVersion: before.dataVersion,
      });
      expect(restored.versions[0]!.commitId).toBeGreaterThan(
        changed.versions[0]!.commitId,
      );
      expect(service.reportGovernanceTask(receipt)).toBe(false);
      expect(
        service.reportGovernanceTask({ ...receipt, requestId: 'third' }),
      ).toBe(false);
      expect(
        service.reportGovernanceTask({
          ...receipt,
          requestId: 'third',
          versions: restored.versions,
          summary: { checks: 0 },
        }),
      ).toBe(false);
    });

    it('evaluates graph:check via slim derived-reference-graph without prepare/openFacts, skips body-only edits, and enforces force/degraded/caller-environment/error guards', async () => {
      const workspace = createWorkspace({
        'limina.config.mjs': 'export default {};\n',
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          include: ['src/**/*.ts'],
        }),
        'src/index.ts': 'export const value: number = 1;\n',
      });
      const loadCurrentConfig = () =>
        makeConfig(workspace.root, {
          cache: undefined,
          regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
        });
      const config = loadCurrentConfig();
      const configPayload = transferConfig(config)!;
      const { service, session } = startService(workspace.root);
      observeFixtureWrites(session, workspace);
      const signal = new AbortController().signal;
      await service.bindWorkspace(
        {
          config: configPayload,
          configHash: 'graph-h1',
          rootDir: workspace.root,
        },
        signal,
      );

      const prepareSpy = vi.spyOn(service, 'prepare');
      const openFactsSpy = vi.spyOn(service, 'openFacts');
      const requestSpy = vi.spyOn(service, 'requestGovernanceTask');
      const reportSpy = vi.spyOn(service, 'reportGovernanceTask');

      const outsideSession = AsyncLocalStorage.snapshot();
      const client = {
        isClosed: false,
        materializeArtifacts: (
          request: Parameters<DaemonComputeClient['materializeArtifacts']>[0],
        ) =>
          outsideSession(() => service.materializeArtifacts(request, signal)),
        openFacts: (request: Parameters<DaemonComputeClient['openFacts']>[0]) =>
          outsideSession(() => service.openFacts(request, signal)),
        prepare: (request: Parameters<DaemonComputeClient['prepare']>[0]) =>
          outsideSession(() => service.prepare(request, signal)),
        readFactPage: (
          request: Parameters<DaemonComputeClient['readFactPage']>[0],
        ) =>
          Promise.resolve(outsideSession(() => service.readFactPage(request))),
        releaseSnapshot: (snapshotId: string) => {
          outsideSession(() => service.releaseSnapshot(snapshotId, false));
        },
        reportGovernanceTask: (request: ReportGovernanceTask) =>
          Promise.resolve(
            outsideSession(() => service.reportGovernanceTask(request)),
          ),
        requestGovernanceTask: (request: RequestGovernanceTask) =>
          outsideSession(() => service.requestGovernanceTask(request, signal)),
        validateFacts: (
          request: Parameters<DaemonComputeClient['validateFacts']>[0],
        ) => outsideSession(() => service.validateFacts(request, signal)),
        validateInputs: async (
          request: Parameters<DaemonComputeClient['validateInputs']>[0],
        ) => (await outsideSession(() => service.validateInputs(request)))[0]!,
        validateWorkspace: () =>
          outsideSession(() => service.validateWorkspace(signal)),
      } as unknown as DaemonComputeClient;

      const runWithSession = async (options?: {
        force?: boolean;
        pinProviders?: boolean;
      }) => {
        const currentConfig = loadCurrentConfig();
        let stats: LiminaCheckRunTaskStats | undefined;
        const notify = vi.fn();
        service.admitCommand(notify);
        const result = await withDaemonSession(
          {
            capabilitiesForPrepare: () => ['graph:check'],
            client,
            command: { action: 'check', flags: {}, name: 'graph' },
            config: currentConfig,
            configHash: 'graph-h1',
            configPayload,
            connectUs: 1,
            force: options?.force === true,
            profile: false,
            rehydratePreparedGraph,
            rehydrateValidatedWorkspace,
            replayProfileTelemetry: () => {},
          },
          async () => {
            const preflight = new LiminaPreflightManager({
              analysisCache: 'read-only',
              config: currentConfig,
              forceAnalysisCache: options?.force === true,
              signal,
            });
            try {
              const isPassed = await isRunGraphCheckImpl(currentConfig, {
                logSuccess: false,
                onStats: (value) => {
                  stats = value;
                },
                preflight,
                ...(options?.pinProviders === true && {
                  providers: preflight.providers,
                }),
              });
              return { isPassed, stats };
            } finally {
              preflight.dispose();
            }
          },
        );
        expect(notify).not.toHaveBeenCalled();
        publishCommand(service);
        return result;
      };

      // 1. Cold run receives slim derived-reference-graph without calling prepare/openFacts or writing disk.
      const cold = await runWithSession({ pinProviders: true });
      expect(cold.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
      expect(existsSync(workspace.file('.limina', 'manifest.json'))).toBe(
        false,
      );
      const coldRequests = requestSpy.mock.calls.map(([request]) => request);
      expect(coldRequests.map((request) => request.subtaskId)).toEqual([
        'graph:routes',
        'graph:project-references',
        'graph:reference-completeness',
      ]);
      for (const request of coldRequests) {
        expect(request).toMatchObject({
          cache: true,
          dependencies: ['derived-reference-graph'],
          taskId: 'graph:check',
        });
      }
      const coldReplies = await Promise.all(
        requestSpy.mock.results.map((result) => result.value),
      );
      expect(
        coldReplies.filter((reply) => reply.payload !== undefined),
      ).toHaveLength(1);
      const commitId = coldReplies[0].versions[0]!.commitId;
      expect(commitId).toBeGreaterThan(0);
      expect(
        reportSpy.mock.calls.map(([report]) => [
          report.subtaskId,
          report.versions[0]!.commitId,
          report.status,
          report.summary?.checks,
        ]),
      ).toEqual([
        ['graph:routes', commitId, 'ok', 1],
        ['graph:project-references', commitId, 'ok', 0],
        ['graph:reference-completeness', commitId, 'ok', 0],
      ]);
      expect(service.reportGovernanceTask(reportSpy.mock.calls[0]![0])).toBe(
        false,
      );
      requestSpy.mockClear();
      reportSpy.mockClear();

      // 2. Unchanged warm run (including pinned providers and sibling outside root) skips and preserves exact phase counts.
      const sibling = `${workspace.root}-sibling`;
      writeFileSync(sibling, 'outside\n');
      let warm;
      try {
        warm = await runWithSession({ pinProviders: true });
      } finally {
        rmSync(sibling, { force: true });
      }
      expect(warm.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
      expect(warm.stats?.passed).toBe(cold.stats?.passed);
      expect(warm.stats?.total).toBe(cold.stats?.total);
      expect(
        warm.stats?.items
          ?.filter((item) => item.itemKind !== 'phase')
          .map(({ name, status, checksTotal, unit }) => ({
            checksTotal,
            name,
            status,
            unit,
          })),
      ).toEqual(
        cold.stats?.items
          ?.filter((item) => item.itemKind !== 'phase')
          .map(({ name, status, checksTotal, unit }) => ({
            checksTotal,
            name,
            status,
            unit,
          })),
      );

      const warmReplies = await Promise.all(
        requestSpy.mock.results.map((result) => result.value),
      );
      expect(
        warmReplies.map((reply) => [
          reply.kind,
          reply.versions[0]!.commitId,
          reply.payload,
        ]),
      ).toEqual([
        ['skip', commitId, undefined],
        ['skip', commitId, undefined],
        ['skip', commitId, undefined],
      ]);
      expect(reportSpy).not.toHaveBeenCalled();
      const requestRule = (checkId: string, index = 0, canCache = true) =>
        service.requestGovernanceTask(
          {
            ...coldRequests[index]!,
            cache: canCache,
            checkId,
            requestId: `${checkId}-${index}`,
          },
          signal,
        );

      // 3. A new observation need not create a new graph commit.
      const future = new Date(Date.now() + 5000);
      workspace.write('src/index.ts', 'export const value: number = 2;\n');
      utimesSync(workspace.file('src/index.ts'), future, future);
      await expect(requestRule('body')).resolves.toMatchObject({
        versions: coldReplies[0].versions,
        kind: 'skip',
      });
      workspace.write('src/extra.ts', 'export const extra = 2;\n');
      await expect(requestRule('extra')).resolves.toMatchObject({
        versions: coldReplies[0].versions,
        kind: 'skip',
      });

      // 4. A single opt-out cannot suppress the other two hits.
      expect((await requestRule('mixed')).kind).toBe('skip');
      expect((await requestRule('mixed', 1, false)).kind).toBe('execute');
      expect((await requestRule('mixed', 2)).kind).toBe('skip');
      const forced = await runWithSession({ force: true, pinProviders: true });
      expect(forced.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
      expect(reportSpy).not.toHaveBeenCalled();

      // 5. Degraded watchers block skipping.
      const degradedSpy = vi
        .spyOn(session, 'isDegraded', 'get')
        .mockReturnValue(true);
      expect((await requestRule('degraded')).kind).toBe('execute');
      degradedSpy.mockRestore();

      // 6. A failed forced check revokes its previous success on this commit.
      service.admitCommand(vi.fn());
      const forcedReply = await requestRule('forced-error', 0, false);
      expect(
        service.reportGovernanceTask({
          requestId: 'forced-error-0',
          versions: forcedReply.versions,
          status: 'error',
          subtaskId: 'graph:routes',
          taskId: 'graph:check',
        }),
      ).toBe(true);
      publishCommand(service);
      expect((await requestRule('after-error')).kind).toBe('execute');

      // 7. A graph that did not use the caller environment can still be reused.
      const environmentController = new AbortController();
      await runWithSession({ pinProviders: true });
      expect(
        (
          await missingCallerEnvironment.run(environmentController, () =>
            requestRule('environment'),
          )
        ).kind,
      ).toBe('skip');

      // 8. prepare omits artifact contents and manifest dependencyEdges/ownedArtifacts on the wire;
      //    materializeArtifacts streams them directly to disk while prepare stays pure-compute.
      const prepared = await service.prepare(
        {
          canPublish: false,
          config: configPayload,
          force: false,
          profile: false,
          purpose: 'complete',
          subscriptionCapabilities: ['checker:build'],
        },
        signal,
      );
      expect(prepared.graph?.artifactPlan.remote).toBe(true);
      expect(prepared.graph?.artifactPlan.changes).toEqual([]);
      expect(prepared.graph?.manifest.dependencyEdges).toEqual([]);
      expect(prepared.graph?.manifest.ownedArtifacts).toEqual([]);
      expect(existsSync(workspace.file('.limina', 'manifest.json'))).toBe(
        false,
      );
      const materialized = await service.materializeArtifacts(
        { snapshotId: prepared.snapshotId },
        signal,
      );
      expect(materialized.kind).toBe('materialized');
      expect(existsSync(workspace.file('.limina', 'manifest.json'))).toBe(true);
      expect(existsSync(workspace.file('.limina', 'tsconfig'))).toBe(true);
      service.releaseSnapshot(prepared.snapshotId);
    });

    it('evaluates proof:check via slim proof-coverage without prepare/openFacts, applies allowlist on the client, and respects cache guards', async () => {
      const workspace = createWorkspace({
        'limina.config.mjs': 'export default {};\n',
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          include: ['src/**/*.ts'],
        }),
        'src/index.ts': 'export const value: number = 1;\n',
        'README.md': '# doc\n',
      });
      const makeProofConfig = (
        allowlist?: readonly { file: string; reason: string }[],
      ) =>
        makeConfig(workspace.root, {
          cache: undefined,
          ...(allowlist !== undefined && {
            proof: { allowlist: [...allowlist] },
          }),
          regions: {
            checkers: { tsc: { include: ['tsconfig.json'] } },
          },
        });
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
      observeFixtureWrites(session, workspace);
      let activeConfig = makeProofConfig();
      let activeHash = 'proof-h1';
      let activePayload = transferConfig(activeConfig)!;
      const rebind = async (
        hash: string,
        allowlist?: readonly { file: string; reason: string }[],
      ) => {
        activeConfig = makeProofConfig(allowlist);
        activeHash = hash;
        activePayload = transferConfig(activeConfig)!;
        await service.bindWorkspace(
          {
            config: activePayload,
            configHash: activeHash,
            rootDir: workspace.root,
          },
          signal,
        );
      };
      await rebind('proof-h1');

      const prepareSpy = vi.spyOn(service, 'prepare');
      const openFactsSpy = vi.spyOn(service, 'openFacts');
      const requestSpy = vi.spyOn(service, 'requestGovernanceTask');
      const reportSpy = vi.spyOn(service, 'reportGovernanceTask');
      const outsideSession = AsyncLocalStorage.snapshot();
      const client = {
        isClosed: false,
        openFacts: (request: Parameters<DaemonComputeClient['openFacts']>[0]) =>
          outsideSession(() => service.openFacts(request, signal)),
        prepare: (request: Parameters<DaemonComputeClient['prepare']>[0]) =>
          outsideSession(() => service.prepare(request, signal)),
        reportGovernanceTask: (request: ReportGovernanceTask) =>
          Promise.resolve(
            outsideSession(() => service.reportGovernanceTask(request)),
          ),
        requestGovernanceTask: (request: RequestGovernanceTask) =>
          outsideSession(() => service.requestGovernanceTask(request, signal)),
        validateWorkspace: () =>
          outsideSession(() => service.validateWorkspace(signal)),
      } as unknown as DaemonComputeClient;

      const runProof = async (options?: {
        force?: boolean;
        pinProviders?: boolean;
      }) => {
        let stats: LiminaCheckRunTaskStats | undefined;
        const issues: LiminaCheckIssue[] = [];
        const notify = vi.fn();
        service.admitCommand(notify);
        const result = await withDaemonSession(
          {
            capabilitiesForPrepare: () => ['proof:check'],
            client,
            command: { action: 'check', flags: {}, name: 'proof' },
            config: activeConfig,
            configHash: activeHash,
            configPayload: activePayload,
            connectUs: 1,
            force: options?.force === true,
            profile: false,
            rehydratePreparedGraph,
            rehydrateValidatedWorkspace,
            replayProfileTelemetry: () => {},
          },
          async () => {
            const preflight = new LiminaPreflightManager({
              analysisCache: 'read-only',
              config: activeConfig,
              forceAnalysisCache: options?.force === true,
              signal,
            });
            try {
              const isPassed = await isRunProofCheckImpl(activeConfig, {
                deferSnapshot: true,
                generatedGraphProvider: () => preflight.ensureGeneratedGraph(),
                issues,
                logSuccess: false,
                onStats: (value) => {
                  stats = value;
                },
                preflight,
                ...(options?.pinProviders === true && {
                  providers: preflight.providers,
                }),
                report: { defer: true },
              });
              return { isPassed, issues, stats };
            } finally {
              preflight.dispose();
            }
          },
        );
        expect(notify).not.toHaveBeenCalled();
        publishCommand(service);
        return result;
      };

      const cold = await runProof({ pinProviders: true });
      expect(cold.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
      expect(existsSync(workspace.file('.limina', 'manifest.json'))).toBe(
        false,
      );
      const proofRules = ['proof:source-coverage'];
      const coldRequests = requestSpy.mock.calls.map(([request]) => request);
      expect(coldRequests.map((request) => request.subtaskId)).toEqual(
        proofRules,
      );
      expect(
        new Set(coldRequests.map((request) => request.requestId)).size,
      ).toBe(1);
      expect(coldRequests[0]?.dependencies).toEqual(['proof-coverage']);
      expect(
        reportSpy.mock.calls.map(([report]) => [
          report.requestId,
          report.subtaskId,
          report.status,
        ]),
      ).toEqual(
        coldRequests.map((request) => [
          request.requestId,
          request.subtaskId,
          'ok',
        ]),
      );
      requestSpy.mockClear();
      reportSpy.mockClear();

      // Warm rerun skips and preserves exact non-phase check items.
      const warm = await runProof({ pinProviders: true });
      expect(warm.isPassed).toBe(true);
      expect(warm.stats?.passed).toBe(cold.stats?.passed);
      expect(warm.stats?.total).toBe(cold.stats?.total);
      const itemShape = (stats: LiminaCheckRunTaskStats | undefined) =>
        stats?.items
          ?.filter((item) => item.itemKind !== 'phase')
          .map(({ name, status, checksTotal, unit }) => ({
            checksTotal,
            name,
            status,
            unit,
          }));
      expect(itemShape(warm.stats)).toEqual(itemShape(cold.stats));
      expect(
        await Promise.all(
          requestSpy.mock.results.map(
            async (result) => (await result.value).kind,
          ),
        ),
      ).toEqual(proofRules.map(() => 'skip'));
      expect(reportSpy).not.toHaveBeenCalled();

      // Body-only edit keeps proof-coverage dataVersion unchanged -> skip.
      const future = new Date(Date.now() + 5000);
      workspace.write('src/index.ts', 'export const value: number = 2;\n');
      utimesSync(workspace.file('src/index.ts'), future, future);
      expect(
        (
          await service.requestGovernanceTask(
            {
              ...coverageRule('query-11'),
              policyDigest: proofPolicy(activeConfig),
            },
            signal,
          )
        ).kind,
      ).toBe('skip');

      // An unowned TypeScript file in the region fails immediately.
      workspace.write('scripts/extra.ts', 'export const extra = 1;\n');
      const uncovered = await runProof({ pinProviders: true });
      expect(uncovered.isPassed).toBe(false);
      expect(
        uncovered.issues.some(
          (issue) =>
            issue.code === LIMINA_CHECK_ISSUE_CODES.proofUncoveredSourceFile,
        ),
      ).toBe(true);

      // Client-evaluated allowlist permits scripts/extra.ts and skips when unchanged.
      await rebind('proof-h2', [
        { file: 'scripts/extra.ts', reason: 'fixture script' },
      ]);
      expect((await runProof({ pinProviders: true })).isPassed).toBe(true);
      expect(
        (
          await service.requestGovernanceTask(
            {
              ...coverageRule('query-12'),
              policyDigest: proofPolicy(activeConfig),
            },
            signal,
          )
        ).kind,
      ).toBe('skip');

      // --force and degraded watcher bypass skip.
      expect(
        (
          await service.requestGovernanceTask(
            {
              ...coverageRule('query-13'),
              policyDigest: proofPolicy(activeConfig),
              cache: false,
            },
            signal,
          )
        ).kind,
      ).toBe('execute');
      const degradedSpy = vi
        .spyOn(session, 'isDegraded', 'get')
        .mockReturnValue(true);
      expect(
        (
          await service.requestGovernanceTask(
            {
              ...coverageRule('query-14'),
              policyDigest: proofPolicy(activeConfig),
            },
            signal,
          )
        ).kind,
      ).toBe('execute');
      degradedSpy.mockRestore();

      // Unused exceptions never create a new source requirement.
      rmSync(workspace.file('scripts/extra.ts'));
      for (const [hash, file] of [
        ['proof-h3', 'src/index.ts'],
        ['proof-h4', 'scripts/missing.ts'],
        ['proof-h5', 'README.md'],
      ] as const) {
        await rebind(hash, [{ file, reason: 'invalid test' }]);
        const unused = await runProof({ pinProviders: true });
        expect(unused.isPassed, file).toBe(true);
        expect(unused.issues).toEqual([]);
      }
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
    });

    function sourceClient(service: DaemonComputeService, signal: AbortSignal) {
      const outsideSession = AsyncLocalStorage.snapshot();
      const client = {
        isClosed: false,
        governanceSignal: signal,
        close() {
          client.isClosed = true;
        },
        openFacts: (request: Parameters<DaemonComputeClient['openFacts']>[0]) =>
          outsideSession(() => service.openFacts(request, signal)),
        prepare: (request: Parameters<DaemonComputeClient['prepare']>[0]) =>
          outsideSession(() => service.prepare(request, signal)),
        readGovernanceData: (request: ReadGovernanceDataRequest) =>
          outsideSession(() => service.readGovernanceData(request, signal)),
        reportGovernanceTask: (request: ReportGovernanceTask) =>
          Promise.resolve(
            outsideSession(() => service.reportGovernanceTask(request)),
          ),
        requestGovernanceTask: (request: RequestGovernanceTask) =>
          outsideSession(() => service.requestGovernanceTask(request, signal)),
        validateWorkspace: () =>
          outsideSession(() => service.validateWorkspace(signal)),
      };
      return client as unknown as DaemonComputeClient;
    }

    it('evaluates source:check via manifest, batched project facts, and Knip plan without prepare/openFacts while sharing derived-reference-graph', async () => {
      const workspace = createWorkspace({
        'limina.config.mjs': 'export default {};\n',
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'packages/pkg-a/package.json': JSON.stringify({
          name: '@ws/pkg-a',
          type: 'module',
        }),
        'packages/pkg-a/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          include: ['src/**/*.ts'],
        }),
        'packages/pkg-a/src/helper.ts': 'export const helper = 1;\n',
        'packages/pkg-a/src/index.ts': 'export const a = 1;\n',
        'packages/pkg-b/package.json': JSON.stringify({
          name: '@ws/pkg-b',
          type: 'module',
        }),
        'packages/pkg-b/tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          include: ['src/**/*.ts'],
        }),
        'packages/pkg-b/src/index.ts': 'export const b = 2;\n',
      });
      const makeSourceConfig = (
        overrides?: Partial<ResolvedLiminaConfig['source']>,
      ) =>
        makeConfig(workspace.root, {
          cache: undefined,
          regions: {
            checkers: {
              tsc: { include: ['packages/*/tsconfig.json'] },
            },
          },
          source: {
            forbidCrossPackageRelativeImports: true,
            knip: false,
            ...overrides,
          },
        });
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
      const recordChange = observeFixtureWrites(session, workspace);
      let activeConfig = makeSourceConfig();
      let activeHash = 'source-h1';
      let activePayload = transferConfig(activeConfig)!;
      const rebind = async (
        hash: string,
        overrides?: Partial<ResolvedLiminaConfig['source']>,
      ) => {
        activeConfig = makeSourceConfig(overrides);
        activeHash = hash;
        activePayload = transferConfig(activeConfig)!;
        await service.bindWorkspace(
          {
            config: activePayload,
            configHash: activeHash,
            rootDir: workspace.root,
          },
          signal,
        );
      };
      await rebind('source-h1');

      const prepareSpy = vi.spyOn(service, 'prepare');
      const openFactsSpy = vi.spyOn(service, 'openFacts');
      const requestSpy = vi.spyOn(service, 'requestGovernanceTask');
      const readSpy = vi.spyOn(service, 'readGovernanceData');
      const client = sourceClient(service, signal);

      const runSource = async (options?: { runGraphFirst?: boolean }) => {
        let stats: LiminaCheckRunTaskStats | undefined;
        let snapshotIssues: readonly SourceCheckIssue[] | undefined;
        const notify = vi.fn();
        service.admitCommand(notify);
        const result = await withDaemonSession(
          {
            capabilitiesForPrepare: () => ['graph:check', 'source:check'],
            client,
            command: { action: 'check', flags: {}, name: 'source' },
            config: activeConfig,
            configHash: activeHash,
            configPayload: activePayload,
            connectUs: 1,
            force: false,
            profile: false,
            rehydratePreparedGraph,
            rehydrateValidatedWorkspace,
            replayProfileTelemetry: () => {},
          },
          async () => {
            const preflight = new LiminaPreflightManager({
              analysisCache: 'read-only',
              config: activeConfig,
              signal,
            });
            try {
              if (options?.runGraphFirst === true) {
                expect(
                  await isRunGraphCheckImpl(activeConfig, {
                    logSuccess: false,
                    preflight,
                    providers: preflight.providers,
                  }),
                ).toBe(true);
              }
              const isPassed = await isRunSourceCheckImpl(activeConfig, {
                deferSnapshot: true,
                generatedGraphProvider: () => preflight.ensureGeneratedGraph(),
                logSuccess: false,
                onSourceSnapshot: (issues) => {
                  snapshotIssues = issues;
                },
                onStats: (value) => {
                  stats = value;
                },
                preflight,
                providers: preflight.providers,
                report: { defer: true },
              });
              return { isPassed, snapshotIssues, stats };
            } finally {
              preflight.dispose();
            }
          },
        );
        expect(notify).not.toHaveBeenCalled();
        publishCommand(service);
        return result;
      };

      // Source consumes the projection held by the three Graph rules without a fourth request.
      const cold = await runSource({ runGraphFirst: true });
      expect(cold.isPassed).toBe(true);
      expect(cold.snapshotIssues).toEqual([]);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
      const derivedRequests = requestSpy.mock.calls.filter(
        ([request]) => request.taskId === 'graph:check',
      );
      expect(derivedRequests.map(([request]) => request.subtaskId)).toEqual([
        'graph:routes',
        'graph:project-references',
        'graph:reference-completeness',
      ]);

      const a = workspace.file('packages', 'pkg-a', 'tsconfig.json');
      const b = workspace.file('packages', 'pkg-b', 'tsconfig.json');
      const sourceRequests = requestSpy.mock.calls
        .map(([request]) => request)
        .filter((request) => request.taskId === 'source:check');
      expect(
        sourceRequests.map(({ subtaskId, target }) => [subtaskId, target]),
      ).toEqual([
        ['source:routes', undefined],
        ['source:tsconfig-scope', a],
        ['source:tsconfig-scope', b],
        ['source:project-ownership', a],
        ['source:project-ownership', b],
        ['source:import-policy', undefined],
        ['source:import-authority', a],
        ['source:import-authority', b],
      ]);
      expect(
        new Set(sourceRequests.map((request) => request.requestId)).size,
      ).toBe(8);
      const clear = () => {
        requestSpy.mockClear();
        readSpy.mockClear();
      };
      const executed = async () => {
        const replies = await Promise.all(
          requestSpy.mock.results.map((result) => result.value),
        );
        return requestSpy.mock.calls
          .filter((_, index) => replies[index].kind === 'execute')
          .map(([{ subtaskId, target }]) => [subtaskId, target]);
      };
      const transferred = () =>
        readSpy.mock.calls.flatMap(([read]) =>
          read.kind === 'source-project-facts' && read.includeImports
            ? read.targets
            : [],
        );
      expect(transferred()).toEqual([a, b]);

      clear();
      const warm = await runSource();
      expect(warm.isPassed).toBe(true);
      expect(warm.snapshotIssues).toEqual([]);
      expect(warm.stats?.passed).toBe(cold.stats?.passed);
      expect(requestSpy).toHaveBeenCalledTimes(8);
      expect(await executed()).toEqual([]);
      expect(transferred()).toEqual([]);

      // Body-only changes preserve every rule's inputs.
      clear();
      const future = new Date(Date.now() + 5000);
      workspace.write(
        'packages/pkg-a/src/index.ts',
        'export const a: number = 42;\n',
      );
      utimesSync(workspace.file('packages/pkg-a/src/index.ts'), future, future);
      expect((await runSource()).isPassed).toBe(true);
      expect(await executed()).toEqual([]);
      expect(transferred()).toEqual([]);

      // 4. Local import edit in pkg-a transfers imports ONLY for pkg-a; pkg-b skips.
      const future2 = new Date(Date.now() + 10_000);
      workspace.write(
        'packages/pkg-a/src/index.ts',
        "import { helper } from './helper.js'; export const a = helper;\n",
      );
      utimesSync(
        workspace.file('packages/pkg-a/src/index.ts'),
        future2,
        future2,
      );
      clear();
      const afterImport = await runSource();
      expect(afterImport.isPassed).toBe(true);
      expect(await executed()).toEqual([['source:import-authority', a]]);
      expect(transferred()).toEqual([a]);
      expect(
        readSpy.mock.calls.some(
          ([read]) => read.kind === 'source-import-policy',
        ),
      ).toBe(true);

      // 5. Rule failure never skips a subsequent failing run while keeping pkg-b skipped.
      const future3 = new Date(Date.now() + 15_000);
      workspace.write(
        'packages/pkg-a/src/index.ts',
        "import { b } from '../../pkg-b/src/index.js'; export const a = b;\n",
      );
      utimesSync(
        workspace.file('packages/pkg-a/src/index.ts'),
        future3,
        future3,
      );
      expect((await runSource()).isPassed).toBe(false);
      clear();
      expect((await runSource()).isPassed).toBe(false);
      expect(await executed()).toEqual([['source:import-authority', a]]);
      expect(transferred()).toEqual([a]);

      // 6. Config hash reset clears memo and two-step Knip governance tracks
      //    per-package completion and cache invalidation while ignoring transient `.tsbuild`.
      await rebind('source-h2', { knip: true });
      const packageA = workspace.file('packages/pkg-a');
      const packageB = workspace.file('packages/pkg-b');
      const openKnip = (checkId: string) =>
        readKnipPackages(service, signal, checkId);

      service.admitCommand(vi.fn());
      const coldKnip = await openKnip('knip-cold');
      expect(coldKnip.payload.pendingPackages).toMatchObject([
        { packageDirectory: packageA, clearKnipCache: true },
        { packageDirectory: packageB, clearKnipCache: true },
      ]);
      const packageBFiles = await service.readGovernanceData(
        {
          checkId: 'knip-cold',
          kind: 'source-knip-package-files',
          graphVersion: coldKnip.graphVersion,
          packageDirectory: packageB,
        },
        signal,
      );
      expect(packageBFiles.payload).toMatchObject({
        packageDirectory: packageB,
        ownerModuleSet: {
          files: [workspace.file('packages/pkg-b/src/index.ts')],
        },
      });
      const batchedFiles = await service.readGovernanceData(
        {
          checkId: 'knip-cold',
          kind: 'source-knip-package-files-batch',
          graphVersion: coldKnip.graphVersion,
          packageDirectories: [packageA, packageB],
        },
        signal,
      );
      expect(batchedFiles.payload).toMatchObject({
        packages: [
          {
            packageDirectory: packageA,
            ownerModuleSet: {
              files: [
                workspace.file('packages/pkg-a/src/helper.ts'),
                workspace.file('packages/pkg-a/src/index.ts'),
              ],
            },
          },
          {
            packageDirectory: packageB,
            ownerModuleSet: {
              files: [workspace.file('packages/pkg-b/src/index.ts')],
            },
          },
        ],
      });
      await expect(
        service.readGovernanceData(
          {
            checkId: 'knip-cold',
            kind: 'source-knip-package-files-batch',
            graphVersion: coldKnip.graphVersion,
            packageDirectories: [packageA, packageA],
          },
          signal,
        ),
      ).rejects.toThrow(/Invalid Knip package batch/);
      await expect(
        service.readGovernanceData(
          {
            checkId: 'knip-cold',
            kind: 'source-knip-package-files-batch',
            graphVersion: coldKnip.graphVersion,
            packageDirectories: [],
          },
          signal,
        ),
      ).rejects.toThrow(/Invalid Knip package batch/);
      // Reject malformed or unknown package reports.
      expect(
        service.reportKnipPackages({
          checkId: 'knip-cold',
          graphVersion: coldKnip.graphVersion,
          completed: [{ checks: -1, packageDirectory: packageB }],
          cacheRefreshed: [],
        }),
      ).toBe(false);
      expect(
        service.reportKnipPackages({
          checkId: 'knip-cold',
          graphVersion: coldKnip.graphVersion,
          completed: [
            { checks: 1, packageDirectory: workspace.file('packages/unknown') },
          ],
          cacheRefreshed: [],
        }),
      ).toBe(false);
      const transientTsbuild = workspace.file('packages/pkg-a/.tsbuild');
      mkdirSync(transientTsbuild, { recursive: true });
      rmSync(transientTsbuild, { force: true, recursive: true });
      expect(service.reportKnipPackages(coldKnip.report)).toBe(true);
      publishCommand(service);

      service.admitCommand(vi.fn());
      const warmKnip = await openKnip('knip-warm');
      expect(warmKnip.payload.pendingPackages).toEqual([]);
      expect(warmKnip.payload.reusedPackages).toBe(2);
      expect(warmKnip.payload.reusedChecks).toBe(2);
      publishCommand(service);

      // Replacing a source subdirectory with a regular file leaves deleted
      // child paths (`sub/leaf.ts`) in the change journal while `sub` is now a
      // file on disk; Knip invalidation must project them to pkg-b without ENOTDIR.
      workspace.write(
        'packages/pkg-b/src/sub/leaf.ts',
        'export const l = 1;\n',
      );
      workspace.write(
        'packages/pkg-b/src/index.ts',
        "import { l } from './sub/leaf.js';\nexport const b = l;\n",
      );
      service.admitCommand(vi.fn());
      const subdirectoryKnip = await openKnip('knip-subdir-seed');
      expect(
        service.reportKnipPackages({
          checkId: 'knip-subdir-seed',
          graphVersion: subdirectoryKnip.graphVersion,
          completed: [{ checks: 1, packageDirectory: packageB }],
          cacheRefreshed: [packageB],
        }),
      ).toBe(true);
      publishCommand(service);

      rmSync(workspace.file('packages/pkg-b/src/sub'), {
        force: true,
        recursive: true,
      });
      recordChange(workspace.file('packages/pkg-b/src/sub/leaf.ts'), 'deleted');
      writeFileSync(workspace.file('packages/pkg-b/src/sub'), 'plain\n');
      recordChange(workspace.file('packages/pkg-b/src/sub'), 'created');
      workspace.write('packages/pkg-b/src/index.ts', 'export const b = 2;\n');
      service.admitCommand(vi.fn());
      const fileProbeKnip = await openKnip('knip-file-child-probe');
      expect(fileProbeKnip.payload.pendingPackages).toMatchObject([
        { packageDirectory: packageB, clearKnipCache: false },
      ]);
      expect(fileProbeKnip.payload.reusedPackages).toBe(1);
      expect(service.reportKnipPackages(fileProbeKnip.report)).toBe(true);
      publishCommand(service);

      // If syncBeforeQuery fails mid-flight (e.g. ELOOP) after source-knip-plan
      // is already published into #latestData, the next query still diffs against
      // the last successfully synced stamps rather than losing unjournaled edits.
      if (process.platform !== 'win32') {
        const unjournaledFuture = new Date(Date.now() + 15_000);
        writeFileSync(
          workspace.file('packages/pkg-b/src/index.ts'),
          'export const b = 777;\n',
        );
        utimesSync(
          workspace.file('packages/pkg-b/src/index.ts'),
          unjournaledFuture,
          unjournaledFuture,
        );
        workspace.write(
          'packages/pkg-a/src/helper.ts',
          'export const helper = 2;\n',
        );
        const loopPath = workspace.file('packages/pkg-a/src/loop.mjs');
        symlinkSync(loopPath, loopPath);
        recordChange(loopPath, 'created');
        service.admitCommand(vi.fn());
        await expect(openKnip('knip-eloop')).rejects.toThrow(
          expect.objectContaining({ code: 'ELOOP' }),
        );
        service.endCommand(false);
        rmSync(loopPath, { force: true });
        recordChange(loopPath, 'deleted');

        service.admitCommand(vi.fn());
        const recoveredKnip = await openKnip('knip-recovered');
        expect(recoveredKnip.payload.pendingPackages).toMatchObject([
          { packageDirectory: packageA, clearKnipCache: false },
          { packageDirectory: packageB, clearKnipCache: false },
        ]);
        expect(recoveredKnip.payload.reusedPackages).toBe(0);
        expect(service.reportKnipPackages(recoveredKnip.report)).toBe(true);
        publishCommand(service);
      }

      // Ordinary source edit invalidates only pkg-b while preserving its Knip cache.
      const future4 = new Date(Date.now() + 20_000);
      workspace.write('packages/pkg-b/src/index.ts', 'export const b = 999;\n');
      utimesSync(
        workspace.file('packages/pkg-b/src/index.ts'),
        future4,
        future4,
      );
      service.admitCommand(vi.fn());
      const editedSource = await openKnip('knip-source-edit');
      expect(editedSource.payload.pendingPackages).toMatchObject([
        { packageDirectory: packageB, clearKnipCache: false },
      ]);
      expect(editedSource.payload.reusedPackages).toBe(1);
      expect(service.reportKnipPackages(editedSource.report)).toBe(true);
      publishCommand(service);

      // Source tsconfig edit invalidates pkg-b with clearKnipCache: true, leaving pkg-a clean.
      const future5 = new Date(Date.now() + 40_000);
      workspace.write(
        'packages/pkg-b/tsconfig.json',
        JSON.stringify({
          compilerOptions: tsOptions({ strictNullChecks: true }),
          include: ['src/**/*.ts'],
        }),
      );
      utimesSync(
        workspace.file('packages/pkg-b/tsconfig.json'),
        future5,
        future5,
      );
      service.admitCommand(vi.fn());
      const editedTsconfig = await openKnip('knip-tsconfig-edit');
      expect(editedTsconfig.payload.pendingPackages).toMatchObject([
        { packageDirectory: packageB, clearKnipCache: true },
      ]);
      expect(editedTsconfig.payload.reusedPackages).toBe(1);
      expect(service.reportKnipPackages(editedTsconfig.report)).toBe(true);
      publishCommand(service);

      // Root knip.json edit clears all packages' governance state and Knip caches.
      workspace.write('knip.json', JSON.stringify({ ignoreWorkspaces: [] }));
      service.admitCommand(vi.fn());
      const editedRootKnip = await openKnip('knip-root-json-edit');
      expect(editedRootKnip.payload.pendingPackages).toMatchObject([
        { packageDirectory: packageA, clearKnipCache: true },
        { packageDirectory: packageB, clearKnipCache: true },
      ]);
      expect(editedRootKnip.payload.reusedPackages).toBe(0);
      publishCommand(service);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
    });

    async function knipStampFixture(folder = '.') {
      const manifest = { name: '@ws/app' };
      const workspace = createWorkspace({
        [`${folder}/package.json`]: JSON.stringify(manifest),
      });
      const directory = workspace.file(folder);
      const config = makeConfig(directory, { source: { knip: true } });
      const context = await collectValidatedWorkspaceContext({
        config,
        rawPackages: [{ directory, name: manifest.name, manifest }],
      });
      const tracker = new KnipGovernanceTracker();
      const options = {
        config,
        isDegraded: false,
        journal: new ChangeJournal(),
        packageFingerprints: new Map([
          [
            directory,
            { membersDigest: 'members', structureDigest: 'structure' },
          ],
        ]),
        pathIndex: new WorkspaceRegionPathIndex(context),
        sourceConfigPaths: [],
      };
      return { options, tracker, workspace };
    }

    it('invalidates Knip for edits below an activated root under node_modules', async () => {
      const folder = 'node_modules/repo';
      const { options, tracker, workspace } = await knipStampFixture(folder);
      const directory = workspace.file(folder);
      tracker.syncBeforeQuery(options);
      tracker.commitReport({
        cacheRefreshed: [directory],
        completed: [{ packageDirectory: directory, checks: 1 }],
      });
      const trace = new IncrementalTrace(randomUUID(), directory);
      runWithIncrementalTrace(trace, () => {
        options.journal.record(
          workspace.file(folder, 'node_modules/dep/index.ts'),
          'updated',
        );
        tracker.syncBeforeQuery(options);
        expect(trace.drain().events).toEqual([]);
        options.journal.record(workspace.file(folder, 'index.ts'), 'updated');
        tracker.syncBeforeQuery(options);
      });
      expect(trace.drain().events.map((row) => row.event)).toMatchObject([
        { action: 'invalidated', input: { via: 'journal', path: 'index.ts' } },
      ]);
    });

    it('invalidates Knip when a dangling link with a colon in its target is redirected or repaired', async () => {
      const { options, tracker, workspace } = await knipStampFixture();
      const file = workspace.file('alias.ts');
      const redirect = (name: string) => {
        const target = workspace.file(name);
        symlinkSync(
          process.platform === 'win32' ? target : `${target}:absent`,
          file,
          'junction',
        );
      };
      const sync = () =>
        tracker.syncBeforeQuery({
          ...options,
          currentStamps: new Map([[file, statStamp(file)]]),
        });
      const complete = () =>
        tracker.commitReport({
          cacheRefreshed: [workspace.root],
          completed: [{ packageDirectory: workspace.root, checks: 1 }],
        });
      redirect('first');
      sync();
      complete();
      const trace = new IncrementalTrace(randomUUID(), workspace.root);
      runWithIncrementalTrace(trace, () => {
        sync();
        expect(trace.drain().events).toEqual([]);
        rmSync(file);
        redirect('second');
        sync();
        complete();
        rmSync(file);
        workspace.write('alias.ts', 'export const alias = true;');
        sync();
      });
      const invalidation = {
        kind: 'knip-package',
        packageDirectory: '.',
        action: 'invalidated',
        clearKnipCache: true,
        input: { via: 'stamp', path: 'alias.ts' },
      };
      expect(trace.drain().events.map((row) => row.event)).toMatchObject([
        invalidation,
        invalidation,
      ]);
    });

    it('traces a retired negative Knip probe without inventing a deletion', async () => {
      const { options, tracker, workspace } = await knipStampFixture();
      const file = workspace.file('absent.d.ts');
      const missing = statStamp(file);
      expect(missing).toBe('missing');
      tracker.syncBeforeQuery({
        ...options,
        currentStamps: new Map([[file, missing]]),
      });
      const trace = new IncrementalTrace(randomUUID(), workspace.root);
      runWithIncrementalTrace(trace, () => {
        tracker.syncBeforeQuery({
          ...options,
          currentStamps: new Map([[file, missing]]),
        });
        expect(trace.drain().events).toEqual([]);
        tracker.syncBeforeQuery({ ...options, currentStamps: new Map() });
      });
      expect(options.journal.version).toBe(0);
      expect(trace.drain().events.map((row) => row.event)).toMatchObject([
        {
          kind: 'knip-package',
          packageDirectory: '.',
          action: 'invalidated',
          reason: 'file',
          input: {
            via: 'stamp',
            path: 'absent.d.ts',
            before: 'missing',
            after: 'untracked',
          },
        },
      ]);
    });

    it.each(['missing', 'file', 'directory'])(
      'distinguishes a %s stamp becoming a directory from an ordinary directory update',
      async (initial) => {
        const { options, tracker, workspace } = await knipStampFixture();
        const file = workspace.file('entry');
        if (initial === 'file') workspace.write('entry', 'contents');
        else if (initial === 'directory') mkdirSync(file);
        const sync = () =>
          tracker.syncBeforeQuery({
            ...options,
            currentStamps: new Map([[file, statStamp(file)]]),
          });
        sync();
        tracker.commitReport({
          cacheRefreshed: [workspace.root],
          completed: [{ packageDirectory: workspace.root, checks: 1 }],
        });
        if (initial === 'file') rmSync(file);
        if (initial !== 'directory') mkdirSync(file);
        workspace.write('entry/other', 'change');
        const trace = new IncrementalTrace(randomUUID(), workspace.root);
        runWithIncrementalTrace(trace, sync);
        const invalidations = trace
          .drain()
          .events.filter(
            ({ event }) =>
              event.kind === 'knip-package' && event.action === 'invalidated',
          );
        expect(invalidations).toHaveLength(initial === 'directory' ? 0 : 1);
      },
    );

    it.each(['stable', 'unknown', 'omitted', 'edited', 'restored'])(
      'guards a missing graph observation only with a known owner and an unchanged parent (%s)',
      async (condition) => {
        const { options, tracker, workspace } = await knipStampFixture();
        const directory = workspace.root;
        const probe = workspace.file('absent.d.ts');
        const missing = new Map([
          [directory, statStamp(directory)],
          [probe, statStamp(probe)],
        ]);
        const owners = new Map([[probe, directory]]);
        tracker.syncBeforeQuery({
          ...options,
          currentStamps: missing,
          missingProbeOwners: condition === 'unknown' ? new Map() : owners,
        });
        tracker.commitReport({
          cacheRefreshed: [directory],
          completed: [{ packageDirectory: directory, checks: 1 }],
        });
        if (condition === 'edited') workspace.write('other', 'changed');
        const remaining = new Map<string, string>();
        if (condition !== 'omitted')
          remaining.set(directory, statStamp(directory));
        const trace = new IncrementalTrace(randomUUID(), directory);
        runWithIncrementalTrace(trace, () => {
          tracker.syncBeforeQuery({ ...options, currentStamps: remaining });
          if (condition === 'restored')
            tracker.syncBeforeQuery({
              ...options,
              currentStamps: missing,
              missingProbeOwners: owners,
            });
        });
        const invalidations = trace
          .drain()
          .events.filter(
            ({ event }) =>
              event.kind === 'knip-package' && event.action === 'invalidated',
          );
        expect(invalidations).toHaveLength(
          condition === 'stable' || condition === 'restored' ? 0 : 1,
        );
      },
    );

    async function seedKnipProbe() {
      const tsconfig = JSON.stringify({
        compilerOptions: tsOptions({ noLib: true }),
        include: ['*.ts'],
      });
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'packages/app/package.json': JSON.stringify({ name: '@ws/app' }),
        'packages/app/tsconfig.json': tsconfig,
        'packages/app/index.ts': 'export const app = 1;\n',
        'packages/lib/package.json': JSON.stringify({ name: '@ws/lib' }),
        'packages/lib/tsconfig.json': tsconfig,
        'packages/lib/index.ts': 'export const lib = 1;\n',
      });
      const app = workspace.file('packages/app');
      const library = workspace.file('packages/lib');
      const probe = workspace.file('packages/lib/candidate.js');
      const paths = executionInputs.getObservedGraphInputPaths;
      const observe = vi
        .spyOn(executionInputs, 'getObservedGraphInputPaths')
        .mockImplementation(
          (graph) => new Set([...(paths(graph) ?? []), probe]),
        );
      const activeConfig = makeConfig(workspace.root, {
        cache: undefined,
        source: { knip: true },
      });
      const config = transferConfig(activeConfig)!;
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;

      await service.bindWorkspace(
        { config, configHash: 'graph', rootDir: workspace.root },
        signal,
      );
      const open = (checkId: string) => {
        service.admitCommand(vi.fn());
        return readKnipPackages(service, signal, checkId);
      };
      const trace = new IncrementalTrace(randomUUID(), workspace.root);
      const cold = await runWithIncrementalTrace(trace, () => open('seed'));
      const captures = trace
        .drain()
        .events.map(({ event }) => event)
        .filter((event) => event.kind === 'knip-probe-capture');
      expect(captures).toHaveLength(1);
      expect(captures[0]!.directories).toBeGreaterThan(0);
      expect(captures[0]!.retained).toBeGreaterThan(0);
      expect(cold.payload.pendingPackages).toHaveLength(2);
      expect(service.reportKnipPackages(cold.report)).toBe(true);
      publishCommand(service);
      observe.mockRestore();
      session.recordChange(
        workspace.write('packages/app/index.ts', 'export const app = 2;\n'),
      );
      return {
        activeConfig,
        app,
        config,
        library,
        open,
        probe,
        session,
        service,
        signal,
        workspace,
      };
    }

    it('invalidates the former Knip owner when a missing graph probe becomes a link into a sibling', async () => {
      const { app, library, open, probe, service } = await seedKnipProbe();
      symlinkSync(app, probe, 'junction');
      const { payload } = await open('redirected');
      const pending = payload.pendingPackages.map(
        ({ packageDirectory }) => packageDirectory,
      );
      expect(new Set(pending)).toEqual(new Set([app, library]));
      expect(payload.reusedPackages).toBe(0);
      service.endCommand(false);
    });

    async function retireKnipProbe() {
      const fixture = await seedKnipProbe();
      const { open, app, service } = fixture;
      const edited = await open('retired');
      expect(edited.payload.pendingPackages).toMatchObject([
        { packageDirectory: app },
      ]);
      expect(edited.payload.reusedPackages).toBe(1);
      expect(edited.payload.hasCacheDependencies).toBe(true);
      expect(service.reportKnipPackages(edited.report)).toBe(true);
      publishCommand(service);
      return fixture;
    }

    it.each(['same', 'later'])(
      'rechecks missing probes when a package uses its old Knip cache in the %s batch',
      async (batch) => {
        const { library, open, service, session, workspace } =
          batch === 'same' ? await seedKnipProbe() : await retireKnipProbe();
        session.recordChange(
          workspace.write('packages/lib/index.ts', 'export const lib = 3;\n'),
        );
        const edited = await open('edit-library');
        expect(
          edited.payload.pendingPackages.filter(
            ({ packageDirectory }) => packageDirectory === library,
          ),
        ).toMatchObject([{ packageDirectory: library, clearKnipCache: false }]);
        expect(edited.payload.hasCacheDependencies).toBe(true);
        workspace.write('packages/lib/candidate.js', 'export const c = 4;');
        expect(service.reportKnipPackages(edited.report)).toBe(false);
        service.endCommand(false);
      },
    );

    it('keeps successful Knip packages guarded when a graph-only probe goes out of scope', async () => {
      const { workspace, library, open, service, config, signal } =
        await retireKnipProbe();
      const trace = new IncrementalTrace(randomUUID(), workspace.root);
      const reused = await runWithIncrementalTrace(trace, () => open('reused'));
      expect(reused.payload.reusedPackages).toBe(2);
      expect(reused.payload.hasCacheDependencies).toBe(true);
      workspace.write('packages/lib/candidate.js', 'export const x = 4;');
      const isApproved = runWithIncrementalTrace(trace, () =>
        service.beginFinish(),
      );
      expect(isApproved).toBe(false);
      const checks = trace
        .drain()
        .events.map(({ event }) => event)
        .filter((event) => event.kind === 'knip-probe-check');
      expect(checks).toMatchObject([
        { phase: 'selection', visited: 1, changed: false },
        { phase: 'validation', visited: 1, changed: true },
      ]);
      service.endCommand(false);
      await service.bindWorkspace(
        { config, configHash: 'graph', rootDir: workspace.root },
        signal,
      );
      const retry = await open('retry');
      expect(retry.payload.pendingPackages).toMatchObject([
        { packageDirectory: library, clearKnipCache: true },
      ]);
      expect(service.reportKnipPackages(retry.report)).toBe(true);
      publishCommand(service);
      const current = await open('refreshed');
      expect(current.payload.reusedPackages).toBe(2);
      expect(current.payload.hasCacheDependencies).toBe(false);
      publishCommand(service);
    });

    it('clears Knip caches only for consumers of changed file dependencies', async () => {
      const external = createWorkspace({});
      const tsconfig = JSON.stringify({
        compilerOptions: tsOptions({ noLib: true }),
        include: ['*.ts'],
      });
      const workspace = createWorkspace({
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n  - packages/*\n',
        'tsconfig.json': tsconfig,
        'index.ts': 'export const root = 1;\n',
        'packages/app/package.json': JSON.stringify({ name: '@ws/app' }),
        'packages/app/tsconfig.json': tsconfig,
        'packages/app/index.ts': 'export const app = 1;\n',
        'packages/app/vite.config.ts': 'export default {};\n',
        'packages/app/other.json': '{}',
        'packages/assets/package.json': JSON.stringify({ name: '@ws/assets' }),
        'packages/assets/tsconfig.json': tsconfig,
        'packages/assets/index.ts': 'export const assets = 1;\n',
        'packages/assets/index.html': '<main></main>',
        'packages/assets/other.html': '<aside></aside>',
      });
      const config = makeConfig(workspace.root, {
        cache: undefined,
        source: {
          knip: {
            root: { cache: { dependencies: ['packages/assets/index.html'] } },
            workspaces: {
              '@ws/app': {
                cache: {
                  dependencies: [
                    '../assets/index.html',
                    'vite.config.ts',
                    external.file('plugin.json'),
                  ],
                },
              },
            },
          },
        },
      });
      const { service, session } = startService(workspace.root);
      const recordChange = manualChanges(session);
      const signal = new AbortController().signal;
      await service.bindWorkspace(
        {
          config: transferConfig(config)!,
          configHash: 'knip-dependencies',
          rootDir: workspace.root,
        },
        signal,
      );
      const run = async (checkId: string) => {
        service.admitCommand(vi.fn());
        const { payload, report } = await readKnipPackages(
          service,
          signal,
          checkId,
        );
        if (payload.pendingPackages.length > 0) {
          expect(service.reportKnipPackages(report)).toBe(true);
        }
        publishCommand(service);
        expect(payload.reusedPackages + payload.pendingPackages.length).toBe(3);
        return Object.fromEntries(
          payload.pendingPackages.map(
            ({ packageDirectory, clearKnipCache }) => [
              packageDirectory,
              { clearKnipCache },
            ],
          ),
        );
      };
      const app = workspace.file('packages/app');
      const clear = { clearKnipCache: true };
      expect(await run('cold')).toEqual({
        [workspace.root]: clear,
        [app]: clear,
        [workspace.file('packages/assets')]: clear,
      });

      workspace.write('packages/app/other.json', '{"unrelated":true}');
      workspace.write('packages/assets/other.html', '<div></div>');
      expect(await run('unrelated')).toEqual({});
      workspace.write('packages/assets/index.html', '<main>updated</main>');
      expect(await run('shared')).toEqual({
        [workspace.root]: clear,
        [app]: clear,
      });

      const plugin = external.write('plugin.json', '{}');
      expect(await run('created')).toEqual({ [app]: clear });
      rmSync(plugin);
      expect(await run('deleted')).toEqual({ [app]: clear });

      recordChange(
        workspace.write('packages/app/index.ts', 'export const app = 222;\n'),
      );
      expect(await run('source')).toEqual({ [app]: { clearKnipCache: false } });
      recordChange(
        workspace.write(
          'packages/app/vite.config.ts',
          'export default { base: "/" };\n',
        ),
      );
      expect(await run('source-input')).toEqual({ [app]: clear });
    });

    it('rejects stale Knip reports and publication when an external dependency changes without a watch event', async () => {
      const external = createWorkspace({ 'plugin.json': '{}' });
      const { service, session, signal, workspace } = await graphPair({
        source: {
          knip: {
            root: { cache: { dependencies: [external.file('plugin.json')] } },
          },
        },
      });
      manualChanges(session);
      const notify = vi.fn();
      const open = (checkId: string) => {
        service.admitCommand(notify);
        return readKnipPackages(service, signal, checkId);
      };
      const pending = [
        { packageDirectory: workspace.root, clearKnipCache: true },
      ];
      const cold = await open('cold');
      expect(cold.payload.pendingPackages).toMatchObject(pending);
      external.write('plugin.json', '{"mode":"first"}');
      expect(service.reportKnipPackages(cold.report)).toBe(false);
      service.endCommand(false);

      notify.mockClear();
      const retry = await open('retry');
      expect(retry.payload.pendingPackages).toMatchObject(pending);
      expect(service.reportKnipPackages(retry.report)).toBe(true);
      external.write('plugin.json', '{"mode":"second"}');
      expect(service.beginFinish()).toBe(false);
      expect(notify).toHaveBeenCalledTimes(1);
      service.endCommand(false);

      const earlier = await open('earlier');
      expect(service.reportKnipPackages(earlier.report)).toBe(true);
      external.write('plugin.json', '{"mode":"third"}');
      await expect(
        readKnipPackages(service, signal, 'same-command'),
      ).rejects.toMatchObject({ name: 'AnalysisInputDriftError' });
      expect(service.beginFinish()).toBe(false);
      service.endCommand(false);

      const stable = await open('stable');
      expect(stable.payload.pendingPackages).toMatchObject(pending);
      expect(service.reportKnipPackages(stable.report)).toBe(true);
      publishCommand(service);

      notify.mockClear();
      const warm = await open('warm');
      expect(warm.payload.reusedPackages).toBe(1);
      rmSync(external.file('plugin.json'));
      expect(service.beginFinish()).toBe(false);
      expect(notify).toHaveBeenCalledTimes(1);
      service.endCommand(false);
      expect(
        (await open('after-delete')).payload.pendingPackages,
      ).toMatchObject(pending);
      publishCommand(service);
    });

    async function seedKnipDependency(hasDependency: boolean) {
      const { activeConfig, config, service, session, signal } =
        await graphPair({
          source: {
            knip: !hasDependency || {
              root: { cache: { dependencies: ['index.html'] } },
            },
          },
        });
      manualChanges(session);
      service.admitCommand(vi.fn());
      const cold = await readKnipPackages(service, signal, 'seed');
      expect(cold.payload.pendingPackages).toHaveLength(1);
      expect(service.reportKnipPackages(cold.report)).toBe(true);
      publishCommand(service);

      return { activeConfig, config, service, signal };
    }

    it.each(['none', 'declared', 'retired'])(
      'blocks disconnected publication only when a reused Knip result needs validation (%s)',
      async (source) => {
        const { activeConfig, config, service, signal } =
          source === 'retired'
            ? await retireKnipProbe()
            : await seedKnipDependency(source === 'declared');
        const client = sourceClient(service, signal);
        service.admitCommand(vi.fn());
        await withDaemonSession(
          {
            capabilitiesForPrepare: () => ['source:check'],
            client,
            command: { action: 'check', flags: {}, name: 'source' },
            completion: { state: 'pending', verdicts: [] },
            config: activeConfig,
            configHash: 'graph',
            configPayload: config,
            connectUs: 1,
            force: false,
            profile: false,
            rehydratePreparedGraph,
            rehydrateValidatedWorkspace,
            replayProfileTelemetry: () => {},
          },
          async () => {
            const profile = new AnalysisObserver(
              'source check',
              performance.now(),
            );
            const isPassed = await runWithProfile(profile, () =>
              isRunSourceCheckImpl(activeConfig, {
                deferSnapshot: true,
                logSuccess: false,
                report: { defer: true },
              }),
            );
            profile.stop(isPassed);
            expect(isPassed).toBe(true);
            expect(profile.snapshot().metrics).toContainEqual(
              expect.objectContaining({
                key: 'governance.source.knip.reused',
                value: source === 'retired' ? 2 : 1,
              }),
            );
            client.close();
            if (source === 'none') {
              await expect(beginDaemonFinish()).resolves.toBeUndefined();
            } else {
              await expect(beginDaemonFinish()).rejects.toBeInstanceOf(
                DaemonComputeDisconnectedError,
              );
            }
          },
        );
        service.endCommand(false);
      },
    );

    it('keeps cache: false Knip packages pending with cache clearing while reusing cached siblings', async () => {
      const tsconfig = JSON.stringify({
        compilerOptions: { module: 'NodeNext', noLib: true, types: [] },
        include: ['index.ts'],
      });
      const workspace = createWorkspace({
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'tsconfig.json': tsconfig,
        'index.ts': 'export const root = 1;\n',
        'packages/app/package.json': JSON.stringify({ name: '@ws/app' }),
        'packages/app/tsconfig.json': tsconfig,
        'packages/app/index.ts': 'export const app = 1;\n',
        'packages/lib/package.json': JSON.stringify({ name: '@ws/lib' }),
        'packages/lib/tsconfig.json': tsconfig,
        'packages/lib/index.ts': 'export const lib = 1;\n',
      });
      const config = makeConfig(workspace.root, {
        cache: undefined,
        source: {
          knip: {
            root: { cache: false },
            workspaces: {
              '@ws/app': { cache: false },
              '@ws/lib': { cache: true },
            },
          },
        },
      });
      const { service, session } = startService(workspace.root);
      manualChanges(session);
      const signal = new AbortController().signal;
      await service.bindWorkspace(
        {
          config: transferConfig(config)!,
          configHash: 'knip-cache-false',
          rootDir: workspace.root,
        },
        signal,
      );
      const run = async (checkId: string) => {
        service.admitCommand(vi.fn());
        const { payload, report } = await readKnipPackages(
          service,
          signal,
          checkId,
        );
        if (payload.pendingPackages.length > 0) {
          expect(service.reportKnipPackages(report)).toBe(true);
        }
        publishCommand(service);
        return {
          pending: Object.fromEntries(
            payload.pendingPackages.map(
              ({ packageDirectory, clearKnipCache }) => [
                packageDirectory,
                { clearKnipCache },
              ],
            ),
          ),
          reusedPackages: payload.reusedPackages,
        };
      };
      const app = workspace.file('packages/app');
      const library = workspace.file('packages/lib');
      const clear = { clearKnipCache: true };
      expect(await run('cold')).toEqual({
        pending: {
          [workspace.root]: clear,
          [app]: clear,
          [library]: clear,
        },
        reusedPackages: 0,
      });
      // Even after reporting all pending packages, cache: false owners stay
      // pending with clearKnipCache: true while the cached sibling is reused.
      expect(await run('warm')).toEqual({
        pending: {
          [workspace.root]: clear,
          [app]: clear,
        },
        reusedPackages: 1,
      });
    });

    it('returns immediately from workspace:validate after daemon validate-workspace without calling prepare', async () => {
      const workspace = createWorkspace({
        'limina.config.mjs': 'export default {};\n',
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
      });
      const config = makeConfig(workspace.root, {});
      const validateWorkspace = vi.fn(async () => {});
      const prepare = vi.fn(async () => {
        throw new Error('prepare must not be called by workspace:validate');
      });
      const client = {
        isClosed: false,
        prepare,
        validateWorkspace,
      } as unknown as DaemonComputeClient;
      const task = createWorkspaceValidationTask({
        config,
        generation: 1,
        segment: 0,
      });
      const outcome = await withDaemonSession(
        {
          capabilitiesForPrepare: () => [],
          client,
          command: { flags: {}, name: 'check' },
          config,
          configHash: 'validate-h1',
          configPayload: transferConfig(config)!,
          connectUs: 1,
          force: false,
          profile: false,
          rehydratePreparedGraph,
          rehydrateValidatedWorkspace,
          replayProfileTelemetry: () => {},
        },
        async () => {
          const preflight = new LiminaPreflightManager({
            analysisCache: false,
            config,
          });
          try {
            return await task.run({
              preflight,
            } as Parameters<typeof task.run>[0]);
          } finally {
            preflight.dispose();
          }
        },
      );
      expect(outcome).toEqual({ issues: [], status: 'passed' });
      expect(validateWorkspace).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(0);
    });
  });

  describe('prepared snapshot and validation reuse', () => {
    const metricValue = (
      metrics:
        | readonly { readonly key: string; readonly value: number }[]
        | undefined,
      key: string,
    ): number =>
      (metrics ?? [])
        .filter((entry) => entry.key === key)
        .reduce((sum, entry) => sum + entry.value, 0);

    it('rediscovers Proof directories after lost events, including a loss before config rebind', async () => {
      const workspace = createWorkspace({
        'limina.config.mjs': 'export default {};\n',
        'package.json': JSON.stringify({ name: 'root', private: true }),
        'pnpm-workspace.yaml': 'packages:\n  - .\n',
        'tsconfig.json': JSON.stringify({
          compilerOptions: tsOptions(),
          include: ['src/**/*.ts'],
        }),
        'src/index.ts': 'export const value = 1;\n',
        'scripts/README.md': '# Tools\n',
      });
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
      const record = manualChanges(session);
      const bind = async (configHash: string) =>
        service.bindWorkspace(
          {
            config: transferConfig(
              makeConfig(workspace.root, {
                cache: undefined,
                proof: { requireAncestorEntry: configHash === 'second' },
              }),
            )!,
            configHash,
            rootDir: workspace.root,
          },
          signal,
        );
      const check = async (label: string, files: number, reused: number) => {
        const result = await service.requestGovernanceTask(
          { ...coverageRule(label), profile: true },
          signal,
        );
        expect(result).toMatchObject({ kind: 'execute', payload: { files } });
        const metric = (suffix: string) =>
          metricValue(
            result.telemetry?.metrics,
            `workspace.descriptor.${suffix}`,
          );
        expect(metric('source-candidates-reused')).toBe(reused);
        expect(metric('source-candidates')).toBe(files - reused);
      };

      await bind('first');
      await check('initial', 1, 0);
      // The last complete inventory is reusable until delivery. An explicit
      // history gap must rediscover the unowned file, including after rebind.
      workspace.write('scripts/extra.ts', 'export {};');
      const delayed = await service.requestGovernanceTask(
        { ...coverageRule('unreported'), profile: true },
        signal,
      );
      expect(delayed).toMatchObject({ kind: 'execute', payload: { files: 1 } });
      expect(
        metricValue(
          delayed.telemetry?.metrics,
          'workspace.descriptor.directories',
        ),
      ).toBe(0);
      record(undefined, 'unknown');
      await check('lost', 2, 0);
      // Recovery must also seed the next inventory. A subsequent local
      // addition should leave the other directory's names reusable.
      record(workspace.write('scripts/more.ts', 'export {};'), 'created');
      await check('after-recovery', 3, 1);
      session.changes.record(undefined, 'unknown');
      await bind('second');
      await check('lost-before-rebind', 3, 0);
      await bind('third');
      await check('policy-only', 3, 3);
    });

    it('reuses prepared snapshots across release and invalidates on upgrade, external drift, force, degraded watcher, and rebind', async () => {
      const workspace = createWorkspace({
        'limina.config.mjs': 'export default {};\n',
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'packages/pkg-a/package.json': JSON.stringify({
          name: '@reuse/pkg-a',
          type: 'module',
        }),
        'packages/pkg-a/tsconfig.json': JSON.stringify({
          compilerOptions: {
            composite: true,
            declaration: true,
            emitDeclarationOnly: true,
            module: 'ESNext',
            moduleResolution: 'Bundler',
            outDir: '../../.tsbuild/pkg-a',
            rootDir: 'src',
            strict: true,
            target: 'ES2022',
          },
          include: ['src/**/*.ts'],
        }),
        'packages/pkg-a/src/index.ts': 'export const value: number = 1;\n',
      });
      const config = makeConfig(workspace.root, {
        cache: true,
        regions: {
          checkers: { tsc: { include: ['packages/*/tsconfig.json'] } },
        },
        source: { knip: false },
      });
      const payload = transferConfig(config)!;
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
      await service.bindWorkspace(
        { config: payload, configHash: 'prep-h1', rootDir: workspace.root },
        signal,
      );
      const prepare = (options: {
        readonly canPublish: boolean;
        readonly force?: boolean;
        readonly requestSignal?: AbortSignal;
      }) =>
        service.prepare(
          {
            canPublish: options.canPublish,
            config: payload,
            force: options.force ?? false,
            profile: true,
            purpose: 'auto',
            subscriptionCapabilities: ['checker:build'],
          },
          options.requestSignal ?? signal,
        );

      // macOS can deliver fixture creation events after the first watch starts.
      // Keep the initial read-only pair quiet, then observe all subsequent edits.
      const setupEvents = vi
        .spyOn(session, 'recordChange')
        .mockImplementation(() => {});
      // 1. Read-only prepare caches snapshot and reuses it across releaseSnapshot
      //    and after the originating client's AbortController disconnects.
      const firstClient = new AbortController();
      const first = await prepare({
        canPublish: false,
        requestSignal: firstClient.signal,
      });
      expect(first.workspaceContext?.sourceConfigPaths).toContain(
        workspace.file('packages/pkg-a/tsconfig.json'),
      );
      expect(
        metricValue(first.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(0);
      expect(first.cachePublication).toBeUndefined();
      service.releaseSnapshot(first.snapshotId);
      firstClient.abort(new Error('Daemon client disconnected.'));

      const second = await prepare({ canPublish: false });
      expect(second.snapshotId).not.toBe(first.snapshotId);
      expect(
        metricValue(second.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(1);
      expect(second.cachePublication).toBeUndefined();
      service.releaseSnapshot(second.snapshotId);
      setupEvents.mockRestore();

      // 2. Upgrading to canPublish misses so detached analysis cache is staged and published.
      const writer = await prepare({ canPublish: true });
      expect(
        metricValue(writer.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(0);
      expect(writer.cachePublication?.kind).toBe('write');
      const localPreflight = new LiminaPreflightManager({
        analysisCache: false,
        config,
      });
      try {
        const published = await publishDetachedAnalysisCache({
          assertCurrent: async () => {
            const [check] = await service.validateInputs({
              mode: 'graph',
              snapshotId: writer.snapshotId,
            });
            expect(check?.ok).toBe(true);
          },
          namespace: localPreflight.artifactNamespace,
          publication: writer.cachePublication!,
        });
        expect(published.published).toBe(true);
        expect(
          service.commitPublication({
            publishedIndexBytes: published.publishedIndexBytes!,
            snapshotId: writer.snapshotId,
          }),
        ).toBe(true);
      } finally {
        localPreflight.dispose();
      }
      service.releaseSnapshot(writer.snapshotId);

      // 3. Subsequent canPublish reuses committed snapshot and omits cachePublication.
      const publishedHit = await prepare({ canPublish: true });
      expect(
        metricValue(publishedHit.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(1);
      expect(publishedHit.cachePublication).toBeUndefined();
      expect(
        await service.materializeArtifacts(
          { snapshotId: publishedHit.snapshotId },
          signal,
        ),
      ).toMatchObject({ kind: 'materialized' });
      service.releaseSnapshot(publishedHit.snapshotId);

      // 4. Reuse the graph at the revision actually installed by this daemon.
      const postMaterialize = await prepare({ canPublish: true });
      expect(
        metricValue(
          postMaterialize.telemetry?.metrics,
          'daemon.prepare.reused',
        ),
      ).toBe(1);
      expect(postMaterialize.cachePublication).toBeUndefined();
      const installed = publishedHit.graph!.artifactPlan;
      expect(installed.baseRevision).not.toBe(installed.desiredRevision);
      expect(postMaterialize.graph).toMatchObject({
        changed: false,
        artifactPlan: {
          baseRevision: installed.desiredRevision,
          baseOwnedPaths: installed.ownedPaths,
          desiredRevision: installed.desiredRevision,
        },
      });
      expect(
        await service.materializeArtifacts(
          { snapshotId: postMaterialize.snapshotId },
          signal,
        ),
      ).toEqual({
        kind: 'materialized',
        changed: false,
        desiredRevision: installed.desiredRevision,
      });
      service.releaseSnapshot(postMaterialize.snapshotId);

      const steadyHit = await prepare({ canPublish: true });
      expect(
        metricValue(steadyHit.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(1);

      // Identical bytes through a new link still fail the normal plan checks.
      const manifestPath = workspace.file('.limina', 'manifest.json');
      const original = workspace.file('.limina', 'original.json');
      renameSync(manifestPath, original);
      try {
        symlinkSync(original, manifestPath, 'file');
        await expect(
          service.materializeArtifacts(
            { snapshotId: steadyHit.snapshotId },
            signal,
          ),
        ).rejects.toThrow(/crosses a symbolic link/u);
      } finally {
        rmSync(manifestPath, { force: true });
        renameSync(original, manifestPath);
      }

      // 5. External manifest drift makes materializeArtifacts return needs-replan and evicts cache.
      const manifestBackup = readFileSync(manifestPath);
      writeFileSync(manifestPath, `${manifestBackup.toString('utf8')}\n`);
      expect(
        await service.materializeArtifacts(
          { snapshotId: steadyHit.snapshotId },
          signal,
        ),
      ).toEqual({ kind: 'needs-replan' });
      service.releaseSnapshot(steadyHit.snapshotId);
      const afterReplan = await prepare({ canPublish: true });
      expect(
        metricValue(afterReplan.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(0);
      service.releaseSnapshot(afterReplan.snapshotId);

      // 6. External index.liminainfo replacement misses.
      const cacheRoot = workspace.file('.limina', 'cache', 'analysis-v2');
      const [bucket] = readdirSync(cacheRoot);
      const indexPath = path.join(cacheRoot, bucket!, 'index.liminainfo');
      const indexBytes = readFileSync(indexPath);
      writeFileSync(indexPath, Buffer.concat([indexBytes, Buffer.from('\n')]));
      const afterStoreChange = await prepare({ canPublish: true });
      expect(
        metricValue(
          afterStoreChange.telemetry?.metrics,
          'daemon.prepare.reused',
        ),
      ).toBe(0);
      service.releaseSnapshot(afterStoreChange.snapshotId);

      // 7. force: true bypasses cache.
      const forced = await prepare({ canPublish: true, force: true });
      expect(
        metricValue(forced.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(0);
      service.releaseSnapshot(forced.snapshotId);

      // 8. Degraded watcher bypasses cache.
      const degradedSpy = vi
        .spyOn(session, 'isDegraded', 'get')
        .mockReturnValue(true);
      const degraded = await prepare({ canPublish: true });
      expect(
        metricValue(degraded.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(0);
      service.releaseSnapshot(degraded.snapshotId);
      degradedSpy.mockRestore();

      // 9. Source edit invalidates cache.
      const warmBeforeEdit = await prepare({ canPublish: false });
      expect(
        metricValue(warmBeforeEdit.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(1);
      service.releaseSnapshot(warmBeforeEdit.snapshotId);

      const sourcePath = workspace.file('packages/pkg-a/src/index.ts');
      writeFileSync(sourcePath, 'export const value: number = 2;\n');
      const future = new Date(Date.now() + 10_000);
      utimesSync(sourcePath, future, future);
      const afterEdit = await prepare({ canPublish: false });
      expect(
        metricValue(afterEdit.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(0);
      service.releaseSnapshot(afterEdit.snapshotId);

      // 10. Rebinding configHash clears snapshot caches.
      await service.bindWorkspace(
        { config: payload, configHash: 'prep-h2', rootDir: workspace.root },
        signal,
      );
      const afterRebind = await prepare({ canPublish: false });
      expect(
        metricValue(afterRebind.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(0);
      service.releaseSnapshot(afterRebind.snapshotId);
      expect(service.status().activeHandles).toBe(0);
    });

    it.runIf(workflowMode() === 'active')(
      'leaves Svelte import failures for the standalone Graph task to report',
      async () => {
        const { fixture } = await createSvelteProducerWorkspace();
        cleanups.push(() =>
          rmSync(fixture.root, { force: true, recursive: true }),
        );
        writeFileSync(
          fixture.path('app/src/App.svelte'),
          '<script lang="ts">import "@fixture/shared/missing.svelte";</script>\n',
        );
        const rootDirectory = normalizeAbsolutePath(fixture.root);
        const config = observeConfig(fixture.path('limina.config.json'));
        const { configHash, qualified } = computeDaemonConfigHash(
          receiveConfig(config),
        );
        expect(qualified).toBe(true);
        const signal = new AbortController().signal;
        for (const capability of ['graph:check', 'graph:prepare'] as const) {
          const { service } = startService(rootDirectory);
          const analysis = {
            force: false,
            profile: false,
            subscriptionCapabilities: [capability],
          };
          service.admitCommand(vi.fn(), true);
          await service.bindWorkspace(
            { config, configHash, rootDir: rootDirectory, analysis },
            signal,
          );
          const request =
            capability === 'graph:check'
              ? service.requestGovernanceTask(graphRule('svelte'), signal)
              : service.prepare(
                  {
                    ...analysis,
                    canPublish: false,
                    config,
                    purpose: 'complete',
                  },
                  signal,
                );
          await expect(request).rejects.toMatchObject({
            issues: expect.arrayContaining([
              expect.objectContaining({
                code: LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed,
                task: 'graph:prepare',
              }),
            ]),
          });
          service.endCommand(false);
          expect(service.status().activeHandles).toBe(0);
        }
      },
    );

    it.runIf(workflowMode() === 'active')(
      'loads Svelte configuration for the requested graph and keeps mixed checks producer-first',
      async () => {
        const { fixture } = await createSvelteProducerWorkspace();
        cleanups.push(() =>
          rmSync(fixture.root, { force: true, recursive: true }),
        );
        const marker = fixture.path('config-loaded');
        writeFileSync(
          fixture.path('app/svelte.config.mjs'),
          `import { writeFileSync } from 'node:fs';
           writeFileSync(new URL('../config-loaded', import.meta.url), 'loaded');
           export default {};`,
        );
        const rootDirectory = normalizeAbsolutePath(fixture.root);
        const config = observeConfig(fixture.path('limina.config.json'));
        const { configHash, qualified } = computeDaemonConfigHash(
          receiveConfig(config),
        );
        expect(qualified).toBe(true);
        const { service } = startService(rootDirectory);
        const signal = new AbortController().signal;
        const prepare = async (
          subscriptionCapabilities: PrepareRequest['subscriptionCapabilities'],
          purpose: 'complete' | 'auto',
        ) => {
          const analysis = {
            force: false,
            profile: true,
            subscriptionCapabilities,
          };
          const wasLoadedBeforeBind = existsSync(marker);
          await service.bindWorkspace(
            { config, configHash, rootDir: rootDirectory, analysis },
            signal,
          );
          expect(existsSync(marker)).toBe(wasLoadedBeforeBind);
          return service.prepare(
            { ...analysis, canPublish: false, config, purpose },
            signal,
          );
        };

        for (const capability of ['graph:check', 'graph:prepare'] as const) {
          const graph = await prepare([capability], 'complete');
          expect(graph.hasSvelteCheckProjects).toBe(true);
          expect(graph.graph?.purpose).toBe('complete');
          expect(existsSync(marker)).toBe(true);
          service.releaseSnapshot(graph.snapshotId);
        }

        const mixed = ['graph:check', 'checker:build'] as const;
        const producer = await prepare(mixed, 'auto');
        expect(producer.graph?.purpose).toBe('producer-build');
        expect(
          metricValue(producer.telemetry?.metrics, 'daemon.prepare.reused'),
        ).toBe(1);
        const second = await prepare(mixed, 'auto');
        expect(second.graph?.purpose).toBe('producer-build');
        expect(
          metricValue(second.telemetry?.metrics, 'daemon.prepare.reused'),
        ).toBe(0);
        service.releaseSnapshot(producer.snapshotId);
        service.releaseSnapshot(second.snapshotId);
        expect(service.status().activeHandles).toBe(0);
      },
    );

    it.runIf(workflowMode() === 'active').each([
      { applyPlans: false, plugin: false },
      { applyPlans: true, plugin: false },
      { applyPlans: true, plugin: true },
      { applyPlans: true, plugin: false, missingEnvironment: true },
    ])(
      'reuses cached producer and consumer snapshots across Svelte handoffs (materialize $applyPlans, Vue plugin $plugin, missing environment $missingEnvironment)',
      async ({ applyPlans, plugin, missingEnvironment }) => {
        const observation = plugin
          ? createWorkspace({}).file('marker')
          : undefined;
        const { fixture } = await createSvelteProducerWorkspace(
          observation &&
            `module.exports = () => ({
              version: 2.2, order: -100,
              parseSFC() {
                if (process.pid === ${process.pid})
                  require('node:fs').writeFileSync(${JSON.stringify(observation)}, 'observed');
              },
            });`,
        );
        cleanups.push(() => {
          rmSync(fixture.root, { force: true, recursive: true });
        });
        if (missingEnvironment)
          writeFileSync(
            fixture.path('svelte.config.mjs'),
            'export default {};',
          );
        const payload = observeConfig(fixture.path('limina.config.json'));
        const config = receiveConfig(payload);
        const { service } = startService(normalizeAbsolutePath(fixture.root));
        const signal = new AbortController().signal;
        await service.bindWorkspace(
          {
            config: payload,
            configHash: 'svelte-reuse-h1',
            rootDir: fixture.root,
          },
          signal,
        );
        const preflight = new LiminaPreflightManager({
          analysisCache: false,
          config,
        });
        cleanups.push(() => preflight.dispose());
        const built = await ensureBuilt({
          config,
          cwd: fixture.root,
          preflight,
          runner: createDefaultRunner({ stdio: 'ignore' }),
        });
        if (!built.hasValidReceipt) {
          throw new Error('Missing producer receipt.');
        }
        const { receipt } = built;
        await materializeProducerDeclarationMirrors(
          receipt,
          preflight.artifactNamespace,
          config.rootDir,
        );
        const prepare = (requestSignal: AbortSignal = signal) =>
          service.prepare(
            {
              canPublish: true,
              config: payload,
              force: false,
              profile: true,
              purpose: 'auto',
              subscriptionCapabilities: [
                'checker:build',
                'graph:check',
                'proof:check',
                'source:check',
              ],
            },
            requestSignal,
          );
        const materialize = async (snapshotId: string, client: AbortSignal) => {
          await expect(
            service.materializeArtifacts({ snapshotId }, client),
          ).resolves.toMatchObject({ kind: 'materialized' });
        };
        const runConsumer = async (
          producer: Awaited<ReturnType<typeof prepare>>,
          requestSignal: AbortSignal = signal,
        ) => {
          if (applyPlans) await materialize(producer.snapshotId, requestSignal);
          const observer = new AnalysisObserver(
            'prepare-consumer',
            performance.now(),
          );
          const response = await runWithProfile(observer, () =>
            service.prepareConsumer(
              {
                generation: producer.generation,
                receiptIdentity: receipt.identity,
                snapshotId: producer.snapshotId,
              },
              requestSignal,
            ),
          );
          observer.stop(true);
          if (applyPlans && !('unavailable' in response))
            await materialize(response.snapshotId, requestSignal);
          return { metrics: observer.snapshot().metrics, response };
        };

        // Run 1: populates consumer cache and publishes analysis snapshot, then disconnects.
        const firstClient = new AbortController();
        const firstProducer = await prepare(firstClient.signal);
        const firstConsumer = await runConsumer(
          firstProducer,
          firstClient.signal,
        );
        const firstConsumerResponse = firstConsumer.response;
        if ('unavailable' in firstConsumerResponse) {
          throw new Error('Expected complete consumer snapshot.');
        }
        expect(
          metricValue(firstConsumer.metrics, 'daemon.consumer.reused'),
        ).toBe(0);
        const publish = async (
          consumer: Awaited<ReturnType<typeof prepare>>,
        ) => {
          if (consumer.cachePublication === undefined) return;
          const published = await publishDetachedAnalysisCache({
            assertCurrent: async () => {
              const [check] = await service.validateInputs({
                mode: 'graph',
                snapshotId: consumer.snapshotId,
              });
              expect(check?.ok).toBe(true);
            },
            namespace: preflight.artifactNamespace,
            publication: consumer.cachePublication,
          });
          if (published.published) {
            service.commitPublication({
              publishedIndexBytes: published.publishedIndexBytes!,
              snapshotId: consumer.snapshotId,
            });
          }
        };
        await publish(firstConsumerResponse);
        service.releaseSnapshot(firstConsumerResponse.snapshotId);
        firstClient.abort(new Error('Daemon client disconnected.'));

        const secondClient = new AbortController();
        const secondProducer = await prepare(secondClient.signal);
        const secondConsumer = await runConsumer(
          secondProducer,
          secondClient.signal,
        );
        if ('unavailable' in secondConsumer.response) {
          throw new Error('Expected complete consumer snapshot.');
        }
        expect(
          metricValue(secondConsumer.metrics, 'daemon.consumer.reused'),
        ).toBe(applyPlans ? 0 : 1);
        if (applyPlans) {
          expect(
            metricValue(
              secondProducer.telemetry?.metrics,
              'daemon.prepare.reused',
            ),
          ).toBe(0);
          const secondPlan = secondProducer.graph!.artifactPlan;
          expect(secondPlan.baseRevision).toBe(
            firstConsumerResponse.graph!.artifactPlan.desiredRevision,
          );
          expect(secondPlan.desiredRevision).not.toBe(
            firstProducer.graph!.artifactPlan.desiredRevision,
          );
          expect(secondConsumer.response.graph!.artifactPlan.baseRevision).toBe(
            secondPlan.desiredRevision,
          );
          expect(secondConsumer.response.cachePublication?.kind).toBe(
            'unchanged',
          );
          await publish(secondConsumer.response);
        } else expect(secondConsumer.response.cachePublication).toBeUndefined();
        service.releaseSnapshot(secondConsumer.response.snapshotId);
        secondClient.abort(new Error('Daemon client disconnected.'));

        if (observation)
          expect(readFileSync(observation, 'utf8')).toBe('observed');
        const thirdClient = new AbortController();
        const thirdProducer = await prepare(thirdClient.signal);
        expect(
          metricValue(
            thirdProducer.telemetry?.metrics,
            'daemon.prepare.reused',
          ),
        ).toBe(plugin ? 0 : 1);
        if (missingEnvironment) {
          await expect(
            missingCallerEnvironment.run(thirdClient, () =>
              runConsumer(thirdProducer, thirdClient.signal),
            ),
          ).rejects.toThrow(/caller environment/);
          expect(thirdClient.signal.aborted).toBe(true);
          expect(service.status().activeHandles).toBe(0);
          return;
        }
        const thirdConsumer = await runConsumer(
          thirdProducer,
          thirdClient.signal,
        );
        if ('unavailable' in thirdConsumer.response) {
          throw new Error('Expected reused consumer snapshot on steady run.');
        }
        expect(
          metricValue(thirdConsumer.metrics, 'daemon.consumer.reused'),
        ).toBe(1);
        service.releaseSnapshot(thirdConsumer.response.snapshotId);

        if (applyPlans) {
          const scoped = fixture.path('app/.limina/check/tsconfig.check.json');
          const bytes = readFileSync(scoped);
          const next = await prepare();
          writeFileSync(scoped, Buffer.concat([bytes, Buffer.from('\n')]));
          const repaired = await runConsumer(next);
          if ('unavailable' in repaired.response)
            throw new Error('Missing consumer after scoped artifact drift.');
          expect(metricValue(repaired.metrics, 'daemon.consumer.reused')).toBe(
            0,
          );
          expect(readFileSync(scoped)).toEqual(bytes);
          service.releaseSnapshot(repaired.response.snapshotId);

          const forged = await prepare();
          await expect(
            service.prepareConsumer(
              {
                generation: forged.generation,
                receiptIdentity: 'forged',
                snapshotId: forged.snapshotId,
              },
              signal,
            ),
          ).rejects.toThrow(/receipt does not match/);
        }

        // Mutating an emitted declaration invalidates the consumer receipt.
        const { outputFile } = receipt.declarations[0]!;
        const originalOutput = readFileSync(outputFile);
        const mutated = Buffer.from(originalOutput);
        mutated[0] = mutated[0]! ^ 1;
        writeFileSync(outputFile, mutated);
        const fourthProducer = await prepare();
        await expect(runConsumer(fourthProducer)).rejects.toThrow(
          /receipt does not match/,
        );
        expect(service.status().activeHandles).toBe(0);
      },
    );

    async function validationWorkspace() {
      const workspace = createWorkspace({
        'limina.config.mjs': 'export default {};\n',
        'package.json': JSON.stringify({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            composite: true,
            declaration: true,
            emitDeclarationOnly: true,
            module: 'ESNext',
            moduleResolution: 'Bundler',
            outDir: '.tsbuild',
            rootDir: 'src',
            strict: true,
            target: 'ES2022',
          },
          include: ['src/**/*.ts'],
        }),
        'src/index.ts': 'export const value: number = 1;\n',
      });
      const config = makeConfig(workspace.root, {
        regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
        source: { knip: false },
      });
      const payload = transferConfig(config)!;
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
      await service.bindWorkspace(
        { config: payload, configHash: 'val-h1', rootDir: workspace.root },
        signal,
      );
      const prepared = await service.prepare(
        {
          canPublish: false,
          config: payload,
          force: false,
          profile: false,
          purpose: 'complete',
          subscriptionCapabilities: ['checker:build'],
        },
        signal,
      );
      const tsconfigPath = workspace.file('tsconfig.json');
      const sourcePath = workspace.file('src/index.ts');
      const selection = {
        configs: [tsconfigPath],
        executedConfigs: [tsconfigPath],
        mode: 'scope' as const,
        paths: [tsconfigPath],
        snapshotId: prepared.snapshotId,
      };
      return {
        prepared,
        selection,
        service,
        session,
        sourcePath,
        tsconfigPath,
        workspace,
      };
    }

    it.each(['delivered change', 'failed peer'] as const)(
      'does not qualify a later peer with evidence from before a %s',
      async (boundary) => {
        const { selection, service, session, sourcePath, workspace } =
          await validationWorkspace();
        const record = manualChanges(session);
        let hasSaved = false;
        const atBoundary = {
          ...selection,
          get configs() {
            if (!hasSaved) {
              hasSaved = true;
              writeFileSync(sourcePath, 'export const value: number = 2;\n');
              if (boundary === 'delivered change') record(sourcePath);
            }
            return boundary === 'failed peer'
              ? [workspace.file('missing.json')]
              : selection.configs;
          },
        };
        const [first, middle, last] = await service.validateInputs(selection, [
          atBoundary,
          selection,
        ]);
        expect(first?.ok).toBe(boundary === 'failed peer');
        const [fresh] = await service.validateInputs(selection);
        expect(fresh).toMatchObject({ ok: false, driftPath: sourcePath });
        expect(middle?.ok).toBe(false);
        expect(last).toMatchObject({ ok: false, driftPath: sourcePath });
      },
    );

    it('reuses validateInputs stamp checkpoints for repeated scope checks and falls through to report drift', async () => {
      const {
        prepared,
        selection,
        service,
        sourcePath,
        tsconfigPath,
        workspace,
      } = await validationWorkspace();
      const lstats = vi.spyOn(fs, 'lstatSync');
      const stats = vi.spyOn(fs, 'statSync');
      syncBuiltinESMExports();
      onTestFinished(() => {
        stats.mockRestore();
        lstats.mockRestore();
        syncBuiltinESMExports();
      });
      const configReads = () =>
        lstats.mock.calls.filter(([file]) => file === tsconfigPath).length +
        stats.mock.calls.filter(([file]) => file === tsconfigPath).length;
      const [opened, peer] = await service.validateInputs(selection, [
        selection,
      ]);
      expect(peer?.ok).toBe(true);
      expect(peer?.scopeId).not.toBe(opened?.scopeId);
      expect(opened?.ok).toBe(true);
      expect(configReads()).toBe(1);
      const scopeId = opened!.scopeId!;

      const observer = new AnalysisObserver('validate', performance.now());
      const [repeatStrict] = await runWithProfile(observer, () =>
        service.validateInputs({
          mode: 'selected',
          scopeId,
          snapshotId: prepared.snapshotId,
        }),
      );
      expect(configReads()).toBe(2);
      const [repeatWithExcept] = await runWithProfile(observer, () =>
        service.validateInputs({
          except: [sourcePath],
          mode: 'selected',
          scopeId,
          snapshotId: prepared.snapshotId,
        }),
      );
      observer.stop(true);
      expect(repeatStrict).toMatchObject({ ok: true, paths: [], scopeId });
      expect(repeatWithExcept).toMatchObject({ ok: true, paths: [], scopeId });
      expect(
        metricValue(
          observer.snapshot().metrics,
          'daemon.execution.validate.reused',
        ),
      ).toBe(2);

      const beforeGraph = configReads();
      const [graphFirst] = await service.validateInputs({
        mode: 'graph',
        snapshotId: prepared.snapshotId,
      });
      expect(configReads() - beforeGraph).toBe(1);
      const [graphSecond] = await service.validateInputs({
        mode: 'graph',
        snapshotId: prepared.snapshotId,
      });
      expect(graphFirst?.ok).toBe(true);
      expect(graphSecond?.ok).toBe(true);
      expect(configReads() - beforeGraph).toBe(2);

      writeFileSync(sourcePath, 'export const value: string = "drifted";\n');
      const future = new Date(Date.now() + 10_000);
      utimesSync(sourcePath, future, future);
      const [driftedSelected] = await service.validateInputs({
        mode: 'selected',
        scopeId,
        snapshotId: prepared.snapshotId,
      });
      expect(driftedSelected?.ok).toBe(false);
      expect(driftedSelected?.driftPath).toBe(sourcePath);

      const validateExcept = (file: string) =>
        service.validateInputs({
          except: [file],
          mode: 'selected',
          scopeId,
          snapshotId: prepared.snapshotId,
        });
      const [managed] = await validateExcept(sourcePath);
      expect(managed?.ok).toBe(true);
      const [differentSpelling] = await validateExcept(
        `${workspace.file('src')}/../src/index.ts`,
      );
      expect(differentSpelling).toMatchObject({
        ok: false,
        driftPath: sourcePath,
      });

      const [driftedGraph] = await service.validateInputs({
        mode: 'graph',
        snapshotId: prepared.snapshotId,
      });
      expect(driftedGraph?.ok).toBe(false);
      expect(driftedGraph?.driftPath).toBe(sourcePath);
      service.releaseSnapshot(prepared.snapshotId);
    });
  });
});
