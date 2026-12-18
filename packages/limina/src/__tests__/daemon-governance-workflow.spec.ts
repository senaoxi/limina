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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import path from 'pathe';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { LiminaStructuredError } from '../check-reporting/errors';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import type { DaemonComputeClient } from '../daemon/compute-client';
import { DaemonComputeService } from '../daemon/compute-service';
import {
  rehydratePreparedGraph,
  rehydrateValidatedWorkspace,
} from '../daemon/compute-snapshot';
import type {
  GovernanceProjectTaskResponse,
  RegionFileOwnersData,
  ReportGovernanceTask,
  RequestGovernanceTask,
  SourceKnipPlanData,
} from '../daemon/protocol';
import { WorkspaceSession } from '../daemon/session';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import { isRunGraphCheckImpl } from '../graph-check/runner';
import { GraphLogger } from '../logger';
import { createWorkspaceValidationTask } from '../pipeline/execution-tasks';
import { runDefaultCheckWithResult } from '../pipeline/runner';
import { LiminaPreflightManager } from '../preflight';
import { publishDetachedAnalysisCache } from '../preflight/analysis-cache-store';
import { computeDaemonConfigHash } from '../preflight/config-observation';
import { withDaemonSession } from '../preflight/daemon-bridge';
import { materializeProducerDeclarationMirrors } from '../preflight/materialization';
import { isRunProofCheckImpl } from '../proof/runner';
import type { SourceCheckIssue } from '../source-check/report';
import { isRunSourceCheckImpl } from '../source-check/runner';
import { ensureBuilt } from '../typecheck/checker/build-runner';
import { createDefaultRunner } from '../typecheck/targets';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';
import {
  createSvelteProducerWorkspace,
  observeConfig,
} from './helpers/producer-workspace';

const execFileAsync = promisify(execFile);
const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

const cleanups: (() => void)[] = [];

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

describe('daemon governance workflow', () => {
  describe('configHash gate and slim transfer', () => {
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
      ).toEqual({ configHash: initial.configHash, reset: false });

      await service.validateWorkspace(signal);
      const firstTask = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'derived-reference-graph',
          taskId: 'builtin:graph-check',
        },
        signal,
      );
      expect(firstTask.kind).toBe('execute');
      expect(
        service.reportGovernanceTask({
          dataKind: 'derived-reference-graph',
          dataVersion: firstTask.dataVersion,
          status: 'ok',
          taskId: 'builtin:graph-check',
        }),
      ).toBe(true);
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
      ).toEqual({ configHash: afterImport.configHash, reset: true });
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

      const { service } = startService(workspace.root);
      const signal = new AbortController().signal;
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
        service.requestGovernanceTask(
          {
            cache: true,
            dataKind: 'derived-reference-graph',
            taskId: 'builtin:graph-check',
          },
          signal,
        ),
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
      const requestAfterRepair = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'derived-reference-graph',
          taskId: 'builtin:graph-check',
        },
        signal,
      );
      expect(requestAfterRepair.kind).toBe('execute');
      expect(
        service.reportGovernanceTask({
          dataKind: 'derived-reference-graph',
          dataVersion: requestAfterRepair.dataVersion,
          status: 'ok',
          taskId: 'builtin:graph-check',
        }),
      ).toBe(true);
      const cachedSkip = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'derived-reference-graph',
          taskId: 'builtin:graph-check',
        },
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
          source: { include: ['a/**/*.ts', 'b/**/*.ts'] },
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
          source: { include: ['a/**/*.ts', 'b/**/*.ts'] },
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
        await service.requestGovernanceTask(
          {
            cache: true,
            dataKind: 'derived-reference-graph',
            taskId: 'builtin:graph-check',
          },
          signal,
        );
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
        regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
      });
      const { service } = startService(workspace.root);
      const signal = new AbortController().signal;
      await service.bindWorkspace(
        {
          config: transferConfig(config)!,
          configHash: 'h1',
          rootDir: workspace.root,
        },
        signal,
      );

      const first = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'derived-reference-graph',
          taskId: 'custom:graph',
        },
        signal,
      );
      expect(first.kind).toBe('execute');
      if (first.kind !== 'execute') throw new Error('Expected execute reply.');
      expect(first.payload).toBeDefined();
      expect(
        service.reportGovernanceTask({
          dataKind: 'derived-reference-graph',
          dataVersion: first.dataVersion,
          status: 'ok',
          taskId: 'custom:graph',
        }),
      ).toBe(true);

      // Body-only edit preserves derived-reference-graph dataVersion -> skip.
      workspace.write(
        'a/index.ts',
        'export function a(): number { return 42; }\n',
      );
      const afterBodyEdit = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'derived-reference-graph',
          taskId: 'custom:graph',
        },
        signal,
      );
      expect(afterBodyEdit).toMatchObject({
        dataVersion: first.dataVersion,
        kind: 'skip',
      });

      // cache: false always executes; matching clientHasVersion omits payload.
      const uncached = await service.requestGovernanceTask(
        {
          cache: false,
          clientHasVersion: first.dataVersion,
          dataKind: 'derived-reference-graph',
          taskId: 'custom:graph',
        },
        signal,
      );
      expect(uncached).toEqual({
        dataVersion: first.dataVersion,
        kind: 'execute',
        reuseClientData: true,
      });

      // region-file-owners reports 0 (missing), 1 (a/index.ts), and 2 (shared.d.ts).
      const ownersReply = await service.requestGovernanceTask(
        {
          cache: false,
          dataKind: 'region-file-owners',
          taskId: 'custom:owners',
        },
        signal,
      );
      expect(ownersReply.kind).toBe('execute');
      if (ownersReply.kind !== 'execute')
        throw new Error('Expected execute reply.');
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
      const { service } = startService(workspace.root);
      const signal = new AbortController().signal;
      await service.bindWorkspace(
        {
          config: transferConfig(config)!,
          configHash: 'h1',
          rootDir: workspace.root,
        },
        signal,
      );
      const request = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'derived-reference-graph',
          taskId: 'builtin:graph-check',
        },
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
        service.reportGovernanceTask({
          dataKind: 'derived-reference-graph',
          dataVersion: request.dataVersion,
          status: 'ok',
          taskId: 'builtin:graph-check',
        }),
      ).toBe(false);
      expect(service.status().taskMemoSize).toBe(0);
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
        return withDaemonSession(
          {
            cachedGovernanceData: new Map(),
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
      };

      // 1. Cold run receives slim derived-reference-graph without calling prepare/openFacts or writing disk.
      const cold = await runWithSession({ pinProviders: true });
      expect(cold.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
      expect(existsSync(workspace.file('.limina', 'manifest.json'))).toBe(
        false,
      );
      expect(
        requestSpy.mock.calls.some(
          ([request]) =>
            request.taskId === 'builtin:graph-check' &&
            request.dataKind === 'derived-reference-graph',
        ),
      ).toBe(true);
      const okReport = reportSpy.mock.calls.find(
        ([request]) =>
          request.taskId === 'builtin:graph-check' && request.status === 'ok',
      )?.[0];
      expect(okReport).toBeDefined();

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

      // 3. Body-only edit and new internal file preserve topology dataVersion -> skip.
      const future = new Date(Date.now() + 5000);
      workspace.write('src/index.ts', 'export const value: number = 2;\n');
      utimesSync(workspace.file('src/index.ts'), future, future);
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'derived-reference-graph',
              taskId: 'builtin:graph-check',
            },
            signal,
          )
        ).kind,
      ).toBe('skip');
      workspace.write('src/extra.ts', 'export const extra = 2;\n');
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'derived-reference-graph',
              taskId: 'builtin:graph-check',
            },
            signal,
          )
        ).kind,
      ).toBe('skip');

      // 4. --force bypasses skip (sends execute, still without calling prepare/openFacts).
      const forcedReply = await service.requestGovernanceTask(
        {
          cache: false,
          dataKind: 'derived-reference-graph',
          taskId: 'builtin:graph-check',
        },
        signal,
      );
      expect(forcedReply.kind).toBe('execute');
      const forced = await runWithSession({ force: true, pinProviders: true });
      expect(forced.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);

      // 5. Degraded watcher blocks skipping.
      const degradedSpy = vi
        .spyOn(session, 'isDegraded', 'get')
        .mockReturnValue(true);
      const whileDegraded = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'derived-reference-graph',
          taskId: 'builtin:graph-check',
        },
        signal,
      );
      expect(whileDegraded.kind).toBe('execute');
      degradedSpy.mockRestore();

      // 6. Error report clears the memoized pass for that dataVersion.
      expect(
        service.reportGovernanceTask({
          dataKind: 'derived-reference-graph',
          dataVersion: okReport!.dataVersion,
          status: 'error',
          taskId: 'builtin:graph-check',
        }),
      ).toBe(true);
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'derived-reference-graph',
              taskId: 'builtin:graph-check',
            },
            signal,
          )
        ).kind,
      ).toBe('execute');

      // 7. A snapshot that did not access the caller environment still skips under
      //    missingCallerEnvironment.
      const environmentController = new AbortController();
      await runWithSession({ pinProviders: true });
      expect(
        (
          await missingCallerEnvironment.run(environmentController, () =>
            service.requestGovernanceTask(
              {
                cache: true,
                dataKind: 'derived-reference-graph',
                taskId: 'builtin:graph-check',
              },
              signal,
            ),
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
            source: { include: ['src/**/*.ts', 'scripts/**/*.ts'] },
          },
        });
      const { service, session } = startService(workspace.root);
      const signal = new AbortController().signal;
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
        return withDaemonSession(
          {
            cachedGovernanceData: new Map(),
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
      };

      const cold = await runProof({ pinProviders: true });
      expect(cold.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
      expect(existsSync(workspace.file('.limina', 'manifest.json'))).toBe(
        false,
      );
      expect(
        requestSpy.mock.calls.some(
          ([request]) =>
            request.taskId === 'builtin:proof-check' &&
            request.dataKind === 'proof-coverage',
        ),
      ).toBe(true);
      expect(
        reportSpy.mock.calls.some(
          ([request]) =>
            request.taskId === 'builtin:proof-check' && request.status === 'ok',
        ),
      ).toBe(true);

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

      // Body-only edit keeps proof-coverage dataVersion unchanged -> skip.
      const future = new Date(Date.now() + 5000);
      workspace.write('src/index.ts', 'export const value: number = 2;\n');
      utimesSync(workspace.file('src/index.ts'), future, future);
      expect(
        (
          await service.requestGovernanceTask(
            {
              allowlistPaths: [],
              cache: true,
              dataKind: 'proof-coverage',
              taskId: 'builtin:proof-check',
            },
            signal,
          )
        ).kind,
      ).toBe('skip');

      // Adding an unowned file inside regions.source fails immediately.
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
              allowlistPaths: [workspace.file('scripts/extra.ts')],
              cache: true,
              dataKind: 'proof-coverage',
              taskId: 'builtin:proof-check',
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
              allowlistPaths: [workspace.file('scripts/extra.ts')],
              cache: false,
              dataKind: 'proof-coverage',
              taskId: 'builtin:proof-check',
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
              allowlistPaths: [workspace.file('scripts/extra.ts')],
              cache: true,
              dataKind: 'proof-coverage',
              taskId: 'builtin:proof-check',
            },
            signal,
          )
        ).kind,
      ).toBe('execute');
      degradedSpy.mockRestore();

      // Invalid allowlist variants fail on the client: already-covered, missing-file, outside-source-boundary.
      rmSync(workspace.file('scripts/extra.ts'));
      for (const [hash, file] of [
        ['proof-h3', 'src/index.ts'],
        ['proof-h4', 'scripts/missing.ts'],
        ['proof-h5', 'README.md'],
      ] as const) {
        await rebind(hash, [{ file, reason: 'invalid test' }]);
        const failed = await runProof({ pinProviders: true });
        expect(failed.isPassed, file).toBe(false);
        expect(
          failed.issues.some(
            (issue) =>
              issue.code === LIMINA_CHECK_ISSUE_CODES.proofAllowlistInvalid,
          ),
          file,
        ).toBe(true);
      }
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
    });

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
      const { service } = startService(workspace.root);
      const signal = new AbortController().signal;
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

      const sharedCache = new Map();
      const runSource = async (options?: {
        cache?: Map<
          RequestGovernanceTask['dataKind'],
          { readonly dataVersion: string; readonly payload: unknown }
        >;
        runGraphFirst?: boolean;
      }) => {
        let stats: LiminaCheckRunTaskStats | undefined;
        let snapshotIssues: readonly SourceCheckIssue[] | undefined;
        return withDaemonSession(
          {
            cachedGovernanceData: options?.cache ?? new Map(),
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
      };

      // 1. Cold run after graph:check reuses derived-reference-graph from session memory (1 RPC total).
      const cold = await runSource({ cache: sharedCache, runGraphFirst: true });
      expect(cold.isPassed).toBe(true);
      expect(cold.snapshotIssues).toEqual([]);
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
      const derivedRequests = requestSpy.mock.calls.filter(
        ([request]) => request.dataKind === 'derived-reference-graph',
      );
      expect(derivedRequests).toHaveLength(1);

      // 2. Warm rerun skips outer source-projects without requesting source-project-facts.
      requestSpy.mockClear();
      const warm = await runSource();
      expect(warm.isPassed).toBe(true);
      expect(warm.snapshotIssues).toEqual([]);
      expect(warm.stats?.passed).toBe(cold.stats?.passed);
      expect(
        requestSpy.mock.calls.some(
          ([request]) => request.dataKind === 'source-project-facts',
        ),
      ).toBe(false);

      // 3. Body-only edit in pkg-a preserves manifest dataVersion -> outer skip.
      const future = new Date(Date.now() + 5000);
      workspace.write(
        'packages/pkg-a/src/index.ts',
        'export const a: number = 42;\n',
      );
      utimesSync(workspace.file('packages/pkg-a/src/index.ts'), future, future);
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'source-projects-manifest',
              taskId: 'builtin:source-projects',
            },
            signal,
          )
        ).kind,
      ).toBe('skip');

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
      requestSpy.mockClear();
      const afterImport = await runSource();
      expect(afterImport.isPassed).toBe(true);
      const batchCallIndex = requestSpy.mock.calls.findIndex(
        ([request]) => request.dataKind === 'source-project-facts',
      );
      expect(batchCallIndex).toBeGreaterThanOrEqual(0);
      const batchReply = await requestSpy.mock.results[batchCallIndex]!.value;
      expect(batchReply.kind).toBe('execute');
      const batchRows =
        batchReply.payload as readonly GovernanceProjectTaskResponse[];
      expect(batchRows).toHaveLength(2);
      const executeRows = batchRows.filter((row) => row.kind === 'execute');
      const skipRows = batchRows.filter((row) => row.kind === 'skip');
      expect(executeRows).toHaveLength(1);
      expect(executeRows[0]?.configPath).toContain('pkg-a');
      expect(executeRows[0]?.imports).toBeDefined();
      expect(skipRows).toHaveLength(1);
      expect(skipRows[0]?.configPath).toContain('pkg-b');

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
      requestSpy.mockClear();
      expect((await runSource()).isPassed).toBe(false);
      expect(
        requestSpy.mock.calls.some(
          ([request]) => request.dataKind === 'source-project-facts',
        ),
      ).toBe(true);

      // 6. Config hash reset clears memo and source-knip-plan tracks enabled plan & edits,
      //    ignoring transient `.tsbuild` creation/removal inside package directories.
      await rebind('source-h2', { knip: true });
      const knipCold = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'source-knip-plan',
          taskId: 'builtin:source-knip',
        },
        signal,
      );
      expect(knipCold.kind).toBe('execute');
      if (knipCold.kind !== 'execute') {
        throw new Error('Expected execute reply for cold Knip plan.');
      }
      expect((knipCold.payload as SourceKnipPlanData).enabled).toBe(true);
      const transientTsbuild = workspace.file('packages/pkg-a/.tsbuild');
      mkdirSync(transientTsbuild, { recursive: true });
      rmSync(transientTsbuild, { force: true, recursive: true });
      expect(
        service.reportGovernanceTask({
          dataKind: 'source-knip-plan',
          dataVersion: knipCold.dataVersion,
          status: 'ok',
          summary: { checks: 0 },
          taskId: 'builtin:source-knip',
        }),
      ).toBe(true);
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'source-knip-plan',
              taskId: 'builtin:source-knip',
            },
            signal,
          )
        ).kind,
      ).toBe('skip');
      const future4 = new Date(Date.now() + 20_000);
      workspace.write('packages/pkg-b/src/index.ts', 'export const b = 999;\n');
      utimesSync(
        workspace.file('packages/pkg-b/src/index.ts'),
        future4,
        future4,
      );
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'source-knip-plan',
              taskId: 'builtin:source-knip',
            },
            signal,
          )
        ).kind,
      ).toBe('execute');
      expect(prepareSpy).toHaveBeenCalledTimes(0);
      expect(openFactsSpy).toHaveBeenCalledTimes(0);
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
          cachedGovernanceData: new Map(),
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

      // 4. Materialization base-revision transition (empty -> materialized) replans once, then hits.
      const postMaterialize = await prepare({ canPublish: true });
      expect(
        metricValue(
          postMaterialize.telemetry?.metrics,
          'daemon.prepare.reused',
        ),
      ).toBe(0);
      if (postMaterialize.cachePublication?.kind === 'write') {
        const postPreflight = new LiminaPreflightManager({
          analysisCache: false,
          config,
        });
        try {
          const published = await publishDetachedAnalysisCache({
            assertCurrent: async () => {
              const [check] = await service.validateInputs({
                mode: 'graph',
                snapshotId: postMaterialize.snapshotId,
              });
              expect(check?.ok).toBe(true);
            },
            namespace: postPreflight.artifactNamespace,
            publication: postMaterialize.cachePublication,
          });
          if (published.published) {
            service.commitPublication({
              publishedIndexBytes: published.publishedIndexBytes!,
              snapshotId: postMaterialize.snapshotId,
            });
          }
        } finally {
          postPreflight.dispose();
        }
      }
      service.releaseSnapshot(postMaterialize.snapshotId);

      const steadyHit = await prepare({ canPublish: true });
      expect(
        metricValue(steadyHit.telemetry?.metrics, 'daemon.prepare.reused'),
      ).toBe(1);

      // 5. External manifest drift makes materializeArtifacts return needs-replan and evicts cache.
      const manifestPath = workspace.file('.limina', 'manifest.json');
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
      'reuses cached producer and consumer snapshots across Svelte handoffs and invalidates on output edit',
      async () => {
        const { fixture } = await createSvelteProducerWorkspace();
        cleanups.push(() => {
          rmSync(fixture.root, { force: true, recursive: true });
        });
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
        const runConsumer = async (
          producer: Awaited<ReturnType<typeof prepare>>,
          requestSignal: AbortSignal = signal,
        ) => {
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
        if (firstConsumerResponse.cachePublication !== undefined) {
          const published = await publishDetachedAnalysisCache({
            assertCurrent: async () => {
              const [check] = await service.validateInputs({
                mode: 'graph',
                snapshotId: firstConsumerResponse.snapshotId,
              });
              expect(check?.ok).toBe(true);
            },
            namespace: preflight.artifactNamespace,
            publication: firstConsumerResponse.cachePublication,
          });
          if (published.published) {
            service.commitPublication({
              publishedIndexBytes: published.publishedIndexBytes!,
              snapshotId: firstConsumerResponse.snapshotId,
            });
          }
        }
        service.releaseSnapshot(firstConsumerResponse.snapshotId);
        firstClient.abort(new Error('Daemon client disconnected.'));

        // Run 2: consumer hits cache after Run 1 disconnected, so producer stays retained.
        const secondClient = new AbortController();
        const secondProducer = await prepare(secondClient.signal);
        const secondConsumer = await runConsumer(
          secondProducer,
          secondClient.signal,
        );
        if ('unavailable' in secondConsumer.response) {
          throw new Error('Expected reused consumer snapshot.');
        }
        expect(
          metricValue(secondConsumer.metrics, 'daemon.consumer.reused'),
        ).toBe(1);
        expect(secondConsumer.response.cachePublication).toBeUndefined();
        service.releaseSnapshot(secondConsumer.response.snapshotId);
        secondClient.abort(new Error('Daemon client disconnected.'));

        // Run 3: both producer and consumer hit cache even after Run 2 disconnected.
        const thirdClient = new AbortController();
        const thirdProducer = await prepare(thirdClient.signal);
        expect(
          metricValue(
            thirdProducer.telemetry?.metrics,
            'daemon.prepare.reused',
          ),
        ).toBe(1);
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

        // Run 4: mutating an emitted declaration output invalidates consumer cache and fails verification.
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

    it('reuses validateInputs stamp checkpoints for repeated scope checks and falls through to report drift', async () => {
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
      const { service } = startService(workspace.root);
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
      const [opened] = await service.validateInputs({
        configs: [tsconfigPath],
        executedConfigs: [tsconfigPath],
        mode: 'scope',
        paths: [],
        snapshotId: prepared.snapshotId,
      });
      expect(opened?.ok).toBe(true);
      const scopeId = opened!.scopeId!;

      const observer = new AnalysisObserver('validate', performance.now());
      const [repeatStrict] = await runWithProfile(observer, () =>
        service.validateInputs({
          mode: 'selected',
          scopeId,
          snapshotId: prepared.snapshotId,
        }),
      );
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

      const [graphFirst] = await service.validateInputs({
        mode: 'graph',
        snapshotId: prepared.snapshotId,
      });
      const [graphSecond] = await service.validateInputs({
        mode: 'graph',
        snapshotId: prepared.snapshotId,
      });
      expect(graphFirst?.ok).toBe(true);
      expect(graphSecond?.ok).toBe(true);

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
