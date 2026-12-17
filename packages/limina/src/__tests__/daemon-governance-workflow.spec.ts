import { effectiveConfigVersion } from '#config/analysis-version';
import type { ResolvedLiminaConfig } from '#config/runner';
import { receiveConfig, transferConfig } from '#config/transfer';
import { collectUserTsconfigGraph } from '#core/tsconfig/actions';
import { normalizeAbsolutePath } from '#utils/path';
import {
  missingCallerEnvironment,
  requireCallerEnvironment,
} from '#utils/request-signal';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import type { DaemonComputeClient } from '../daemon/compute-client';
import { DaemonComputeService } from '../daemon/compute-service';
import {
  rehydratePreparedGraph,
  rehydrateValidatedWorkspace,
} from '../daemon/compute-snapshot';
import type {
  RegionFileOwnersData,
  ReportGovernanceTask,
  RequestGovernanceTask,
} from '../daemon/protocol';
import { WorkspaceSession } from '../daemon/session';
import { SnapshotFacts } from '../daemon/snapshot-facts';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import { isRunGraphCheckImpl } from '../graph-check/runner';
import { validateUserTsconfigGraph } from '../graph-check/user-tsconfig-graph';
import { GraphLogger } from '../logger';
import { runDefaultCheckWithResult } from '../pipeline/runner';
import { LiminaPreflightManager } from '../preflight';
import { computeDaemonConfigHash } from '../preflight/config-observation';
import { withDaemonSession } from '../preflight/daemon-bridge';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';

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

      const firstTask = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'user-tsconfig-graph',
          taskId: 'builtin:b2-user-graph',
        },
        signal,
      );
      expect(firstTask.kind).toBe('execute');
      expect(
        service.reportGovernanceTask({
          dataKind: 'user-tsconfig-graph',
          dataVersion: firstTask.dataVersion,
          status: 'ok',
          taskId: 'builtin:b2-user-graph',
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

    it('blocks downstream tasks in default check and never memoizes an error verdict', async () => {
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
      const request1 = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'user-tsconfig-graph',
          taskId: 'builtin:b2-user-graph',
        },
        signal,
      );
      expect(request1.kind).toBe('execute');
      service.reportGovernanceTask({
        dataKind: 'user-tsconfig-graph',
        dataVersion: request1.dataVersion,
        status: 'error',
        taskId: 'builtin:b2-user-graph',
      });
      const request2 = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'user-tsconfig-graph',
          taskId: 'builtin:b2-user-graph',
        },
        signal,
      );
      expect(request2.kind).toBe('execute');

      // Repair source tsconfig by removing references.
      workspace.write(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: tsOptions(),
          files: ['src/index.ts'],
        }),
      );
      const request3 = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'user-tsconfig-graph',
          taskId: 'builtin:b2-user-graph',
        },
        signal,
      );
      expect(request3.kind).toBe('execute');
      expect(request3.dataVersion).not.toBe(request1.dataVersion);
      expect(
        service.reportGovernanceTask({
          dataKind: 'user-tsconfig-graph',
          dataVersion: request3.dataVersion,
          status: 'ok',
          taskId: 'builtin:b2-user-graph',
        }),
      ).toBe(true);
      const request4 = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'user-tsconfig-graph',
          taskId: 'builtin:b2-user-graph',
        },
        signal,
      );
      expect(request4.kind).toBe('skip');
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

    it('keeps .limina/tsconfig absent, blocks checker:build, and runs graph/source/proof on B-1.1 declaration cycle', async () => {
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
      expect(byLabel.get('graph:check')?.status).toBe('failed');
      expect(byLabel.get('source:check')?.status).toBe('passed');
      expect(byLabel.get('proof:check')?.status).toBe('passed');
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
          dataKind: 'user-tsconfig-graph',
          taskId: 'builtin:b2-user-graph',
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
          dataKind: 'user-tsconfig-graph',
          dataVersion: request.dataVersion,
          status: 'ok',
          taskId: 'builtin:b2-user-graph',
        }),
      ).toBe(false);
      expect(service.status().taskMemoSize).toBe(0);
    });

    it('skips graph:check before prepare/openFacts on unchanged workspaces, preserves prewarm binding, and invalidates on edits, new files, caller environment, degraded watch, force, and errors', async () => {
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

      // 1. Cold run misses skip gate without triggering a duplicate prepare, then records pass.
      const cold = await runWithSession({ pinProviders: true });
      expect(cold.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      expect(openFactsSpy).toHaveBeenCalledTimes(1);
      expect(
        requestSpy.mock.calls.some(
          ([request]) => request.taskId === 'builtin:graph-check',
        ),
      ).toBe(true);
      expect(
        reportSpy.mock.calls.some(
          ([request]) =>
            request.taskId === 'builtin:graph-check' && request.status === 'ok',
        ),
      ).toBe(true);
      expect(service.status().prewarm.bound).toBe(true);

      // 2. Unchanged warm run (including pinned providers like limina check and
      //    sibling entries outside workspace.root) skips prepare/openFacts and
      //    preserves exact phase counts and prewarm binding.
      const sibling = `${workspace.root}-sibling`;
      writeFileSync(sibling, 'outside\n');
      let warm;
      try {
        warm = await runWithSession({ pinProviders: true });
      } finally {
        rmSync(sibling, { force: true });
      }
      expect(warm.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      expect(openFactsSpy).toHaveBeenCalledTimes(1);
      expect(service.status().prewarm.bound).toBe(true);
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

      // 3. --force bypasses the skip gate and reruns prepare/openFacts.
      const forced = await runWithSession({ force: true, pinProviders: true });
      expect(forced.isPassed).toBe(true);
      expect(prepareSpy).toHaveBeenCalledTimes(2);
      expect(openFactsSpy).toHaveBeenCalledTimes(2);

      // 4. Degraded watcher blocks skipping.
      const degradedSpy = vi
        .spyOn(session, 'isDegraded', 'get')
        .mockReturnValue(true);
      const whileDegraded = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'graph-check',
          taskId: 'builtin:graph-check',
        },
        signal,
      );
      expect(whileDegraded.kind).toBe('execute');
      degradedSpy.mockRestore();

      // 4b. Delayed watcher events for already-stamped unchanged files still skip,
      //     whereas an unknown event (journal overflow) forces execute.
      session.recordChange(workspace.file('src/index.ts'), 'updated');
      session.recordChange(workspace.file('limina.config.mjs'), 'updated');
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'graph-check',
              taskId: 'builtin:graph-check',
            },
            signal,
          )
        ).kind,
      ).toBe('skip');
      session.recordChange(undefined, 'unknown');
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'graph-check',
              taskId: 'builtin:graph-check',
            },
            signal,
          )
        ).kind,
      ).toBe('execute');
      await runWithSession({ pinProviders: true });

      // 5. Creating a new file in an observed source directory invalidates via directory stamp
      //    even before a watcher callback fires.
      workspace.write('src/extra.ts', 'export const extra = 2;\n');
      const afterNewFile = await service.requestGovernanceTask(
        {
          cache: true,
          dataKind: 'graph-check',
          taskId: 'builtin:graph-check',
        },
        signal,
      );
      expect(afterNewFile.kind).toBe('execute');

      // Re-record pass after the new file, then verify tsconfig and package.json edits invalidate.
      await runWithSession({ pinProviders: true });
      const future = new Date(Date.now() + 5000);
      workspace.write(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: tsOptions({ noUnusedLocals: true }),
          include: ['src/**/*.ts'],
        }),
      );
      utimesSync(workspace.file('tsconfig.json'), future, future);
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'graph-check',
              taskId: 'builtin:graph-check',
            },
            signal,
          )
        ).kind,
      ).toBe('execute');

      await runWithSession({ pinProviders: true });
      workspace.write(
        'package.json',
        JSON.stringify({
          description: 'changed',
          name: 'root',
          private: true,
          type: 'module',
        }),
      );
      utimesSync(workspace.file('package.json'), future, future);
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'graph-check',
              taskId: 'builtin:graph-check',
            },
            signal,
          )
        ).kind,
      ).toBe('execute');

      // 6. Error report clears any previously memoized graph-check pass.
      await runWithSession({ pinProviders: true });
      expect(
        service.reportGovernanceTask({
          dataKind: 'graph-check',
          dataVersion: 'graph-check:error',
          status: 'error',
          taskId: 'builtin:graph-check',
        }),
      ).toBe(true);
      expect(
        (
          await service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'graph-check',
              taskId: 'builtin:graph-check',
            },
            signal,
          )
        ).kind,
      ).toBe('execute');

      // 7. A snapshot that did not access the caller environment still skips under
      //    missingCallerEnvironment, whereas one that called requireCallerEnvironment() does not.
      const environmentController = new AbortController();
      await runWithSession({ pinProviders: true });
      expect(
        (
          await missingCallerEnvironment.run(environmentController, () =>
            service.requestGovernanceTask(
              {
                cache: true,
                dataKind: 'graph-check',
                taskId: 'builtin:graph-check',
              },
              signal,
            ),
          )
        ).kind,
      ).toBe('skip');
      const environmentSession = startService(workspace.root);
      await environmentSession.service.bindWorkspace(
        {
          config: configPayload,
          configHash: 'graph-h2',
          rootDir: workspace.root,
        },
        signal,
      );
      const prepared = await environmentSession.service.prepare(
        {
          canPublish: false,
          config: configPayload,
          force: false,
          profile: false,
          purpose: 'complete',
          subscriptionCapabilities: ['graph:check'],
        },
        signal,
      );
      const originalFactsPrepare = SnapshotFacts.prototype.prepare;
      const factsSpy = vi
        .spyOn(SnapshotFacts.prototype, 'prepare')
        .mockImplementationOnce(function (this: SnapshotFacts, ...arguments_) {
          requireCallerEnvironment();
          return originalFactsPrepare.apply(this, arguments_);
        });
      await environmentSession.service.openFacts(
        {
          configVersion: effectiveConfigVersion(loadCurrentConfig())!,
          domain: 'graph',
          generation: prepared.generation,
          snapshotId: prepared.snapshotId,
        },
        signal,
      );
      factsSpy.mockRestore();
      expect(
        environmentSession.service.reportGovernanceTask({
          dataKind: 'graph-check',
          dataVersion: 'graph-check:miss',
          snapshotId: prepared.snapshotId,
          status: 'ok',
          summary: {
            checks: 1,
            phaseChecks: { completeness: 0, references: 0, routes: 1 },
            projects: 1,
          },
          taskId: 'builtin:graph-check',
        }),
      ).toBe(true);
      expect(
        (
          await missingCallerEnvironment.run(environmentController, () =>
            environmentSession.service.requestGovernanceTask(
              {
                cache: true,
                dataKind: 'graph-check',
                taskId: 'builtin:graph-check',
              },
              signal,
            ),
          )
        ).kind,
      ).toBe('execute');
      expect(
        (
          await environmentSession.service.requestGovernanceTask(
            {
              cache: true,
              dataKind: 'graph-check',
              taskId: 'builtin:graph-check',
            },
            signal,
          )
        ).kind,
      ).toBe('skip');
      environmentSession.service.releaseSnapshot(prepared.snapshotId);
    });
  });
});
