import { loadConfig, type ResolvedLiminaConfig } from '#config/runner';
import { createAnalysisProviders } from '#core';
import { chmod, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CHECK_ISSUE_SNAPSHOT_VERSION,
  readCheckIssueSnapshot,
  readSourceIssueSnapshot,
  writeNotRunCheckIssueSnapshot,
} from '../check-reporting/snapshot';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { runExecutionTasks } from '../execution/executor';
import { ResourceLockSet } from '../execution/resources';
import { createCheckRunRecorder } from '../execution/run-recorder';
import { LiminaOptionalToolMissingError } from '../execution/tools';
import { createLiminaCheckFlowReporter, LiminaFlowReporter } from '../flow';
import {
  createDefaultExecutionPlan,
  createExecutionPlan,
  describePipeline,
  normalizePipelineStep,
  runDefaultCheck,
  runPipeline,
  runPipelineWithResult,
} from '../pipeline/runner';
import { createCheckerTaskStats } from '../pipeline/stats';
import { LiminaPreflightManager } from '../preflight/manager';
import { createCheckerTargetId } from '../typecheck/targets';
import {
  createTemporaryDirectory,
  stringifyConfig as stringifyJson,
  writeFiles,
  writeText,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';

type ExecutionPlanTask = ReturnType<
  typeof createDefaultExecutionPlan
>['tasks'][number];

const DEFAULT_ISSUE_TASKS = [
  'graph:check',
  'source:check',
  'proof:check',
  'checker:build',
  'checker:typecheck',
];

const COMMAND_DETAIL_STEP = nodeCommandStep(
  "console.log(Buffer.from('Y29tbWFuZCBkZXRhaWw=', 'base64').toString())",
);

const buildCompilerOptions = {
  composite: true,
  declaration: true,
  emitDeclarationOnly: true,
  incremental: true,
  module: 'ESNext',
  moduleResolution: 'bundler',
  noEmit: false,
  outDir: './.tsbuild',
  strict: true,
  target: 'ES2023',
  types: [],
};

const green = (message: string): string => `\u{1B}[32m${message}\u{1B}[0m`;

function deferred<T>() {
  return Promise.withResolvers<T>();
}

function nodeCommandStep(script: string) {
  return {
    args: ['-e', script],
    command: process.execPath,
    type: 'command' as const,
  };
}

function passTaskRun() {
  return Promise.resolve({ issues: [], status: 'passed' as const });
}

function findTaskByIssueTask(
  tasks: readonly ExecutionPlanTask[],
  issueTask: string,
): ExecutionPlanTask {
  return tasks.find((task) => task.issueTask === issueTask)!;
}

function stubTasksWithSpies(
  tasks: readonly ExecutionPlanTask[],
  shouldStub: (task: ExecutionPlanTask) => boolean = (task) =>
    task.kind === 'task',
) {
  return tasks.filter(shouldStub).map((task) => {
    const run = vi.fn();
    task.run = async () => {
      run();
      return { issues: [], status: 'passed' };
    };
    return { run, task };
  });
}

function recordTaskPhases(
  task: ExecutionPlanTask,
  phaseName: string,
  phases: string[],
): void {
  const originalRun = task.run;
  task.run = async (context) => {
    phases.push(`${phaseName}:start`);
    const result = await originalRun(context);
    phases.push(`${phaseName}:end`);
    return result;
  };
}

function expectChunksContain(
  chunks: readonly string[],
  snippets: readonly string[],
): void {
  for (const snippet of snippets) {
    expect(chunks.some((chunk) => chunk.includes(snippet))).toBe(true);
  }
}

async function withConfigFixture<T>(
  run: (config: ResolvedLiminaConfig) => Promise<T>,
): Promise<T> {
  const rootDirectory = await createTemporaryDirectory('limina-pipeline-');
  const configPath = path.join(rootDirectory, 'limina.config.mjs');

  await writeFiles(rootDirectory, {
    'limina.config.mjs': 'export default {};\n',
    'package.json': stringifyJson({ name: 'fixture', private: true }),
    'pnpm-workspace.yaml': 'packages: []\n',
  });

  const config = withFixtureGovernanceRoot({
    configPath,
    rootDir: rootDirectory,
  });

  try {
    return await run(config);
  } finally {
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

async function withPreflightFixture<T>(
  run: (context: {
    config: ResolvedLiminaConfig;
    preflight: LiminaPreflightManager;
    runPlan: (
      plan: ReturnType<typeof createDefaultExecutionPlan>,
    ) => ReturnType<typeof runExecutionTasks>;
  }) => Promise<T>,
): Promise<T> {
  return withConfigFixture(async (config) => {
    const preflight = new LiminaPreflightManager({ config });
    const runPlan = (plan: ReturnType<typeof createDefaultExecutionPlan>) =>
      runExecutionTasks({
        command: 'limina check',
        preflight,
        rootDir: config.rootDir,
        tasks: plan.tasks,
      });
    try {
      return await run({ config, preflight, runPlan });
    } finally {
      preflight.dispose();
    }
  });
}

function expectPassedCheckItem(name: string) {
  return expect.arrayContaining([
    expect.objectContaining({ name, status: 'passed' }),
  ]);
}

async function withPassingCheckFixture<T>(
  run: (config: ResolvedLiminaConfig) => Promise<T>,
): Promise<T> {
  return withConfigFixture(async (config) => {
    const rootDirectory = config.rootDir;

    await writeFiles(rootDirectory, {
      'node_modules/.bin/tsc': '#!/usr/bin/env sh\nexit 0\n',
      'node_modules/.bin/tsc.cmd': '@ECHO OFF\r\nEXIT /B 0\r\n',
      'node_modules/typescript/package.json': stringifyJson({
        name: 'tsc',
        version: '0.0.0-fixture',
      }),
      'packages/app/package.json': stringifyJson({
        exports: { '.': './src/index.ts' },
        name: '@fixture/app',
        scripts: { build: 'limina build tsconfig.json' },
        type: 'module',
        version: '1.0.0',
      }),
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': stringifyJson({
        compilerOptions: buildCompilerOptions,
        include: ['src/**/*.ts'],
        liminaOptions: { outputs: {} },
      }),
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'tsconfig.json': stringifyJson({
        files: [],
        references: [{ path: './packages/app/tsconfig.json' }],
      }),
    });
    await chmod(path.join(rootDirectory, 'node_modules/.bin/tsc'), 0o755);

    config.regions = {
      checkers: {
        tsc: { include: ['tsconfig.json', '**/tsconfig.json'] },
      },
    };
    config.source = { knip: false };
    config.pipelines = {
      demo: ['graph:check', 'source:check', 'proof:check', 'checker:build'],
    };

    return run(config);
  });
}

async function createRecordedDemoPipeline(
  config: ResolvedLiminaConfig,
  options: { writeInitialSnapshot?: boolean } = {},
) {
  const plan = createExecutionPlan(config, 'demo');
  const recorder = createCheckRunRecorder({
    command: 'limina check demo',
    configPath: config.configPath,
    pipeline: 'demo',
    plannedTasks: plan.tasks,
    rootDir: config.rootDir,
  });

  if (options.writeInitialSnapshot) {
    await writeNotRunCheckIssueSnapshot({
      artifactNamespace: createLiminaArtifactNamespace({
        generation: 0,
        rootDir: config.rootDir,
      }),
      command: 'limina check demo',
      rootDir: config.rootDir,
      run: recorder.getRunSummary(),
    });
  }

  return { plan, recorder };
}

async function createOutputPackage(
  rootDirectory: string,
  packageName: string,
  source: string,
): Promise<string> {
  const packageDirectoryName = packageName.split('/').at(-1) ?? packageName;
  const outputDirectory = path.join(
    rootDirectory,
    'packages',
    packageDirectoryName,
    'dist',
  );

  await writeFiles(outputDirectory, {
    'index.js': source,
    'LICENSE.md': 'MIT\n',
    'package.json': JSON.stringify({
      dependencies: { '@example/dep': '1.0.0' },
      exports: { '.': './index.js' },
      name: packageName,
    }),
    'README.md': '# Example package\n',
  });

  return path.relative(rootDirectory, outputDirectory);
}

function createFlow(): { chunks: string[]; flow: LiminaFlowReporter } {
  const chunks: string[] = [];

  return {
    chunks,
    flow: new LiminaFlowReporter({
      env: { CI: 'true' },
      forceTty: false,
      output: {
        write: (message) => {
          chunks.push(message);
        },
      },
      stdout: { isTTY: false },
    }),
  };
}

function createTtyFlow(mode: 'check' | 'default' = 'default'): {
  chunks: string[];
  flow: LiminaFlowReporter;
} {
  const chunks: string[] = [];
  const options = {
    env: {},
    forceTty: true,
    stdout: {
      columns: 120,
      isTTY: true,
      write: (message: string | Uint8Array) => {
        chunks.push(
          message instanceof Uint8Array
            ? Buffer.from(message).toString()
            : message,
        );
        return true;
      },
    },
  };

  return {
    chunks,
    flow:
      mode === 'check'
        ? createLiminaCheckFlowReporter(options)
        : new LiminaFlowReporter(options),
  };
}

async function assertPreflightGeneratedGraphCalls(
  steps: NonNullable<ResolvedLiminaConfig['pipelines']>[string],
  expectedCallCount: number,
): Promise<void> {
  await withConfigFixture(async (config) => {
    let preflight: LiminaPreflightManager;
    const generatedGraphProvider = vi.fn(() =>
      preflight.providers.buildGraph.getGraph(),
    );
    preflight = new LiminaPreflightManager({ config, generatedGraphProvider });
    config.pipelines = { demo: steps };

    await expect(runPipeline(config, 'demo', { preflight })).resolves.toBe(
      true,
    );
    expect(generatedGraphProvider).toHaveBeenCalledTimes(expectedCallCount);
  });
}

describe('ExecutionPlan construction', () => {
  it('preserves ordered steps across filesystem generations without a premature full graph barrier', async () => {
    await withConfigFixture(async (config) => {
      config.pipelines = {
        demo: [
          'checker:build',
          { command: 'command-a', type: 'command' },
          'checker:typecheck',
          { command: 'command-b', type: 'command' },
          'checker:build',
        ],
      };

      const plan = createExecutionPlan(config, 'demo');
      expect(
        plan.tasks.map(({ generation, kind, label }) => ({
          generation,
          kind,
          label,
        })),
      ).toEqual([
        { generation: 0, kind: 'preparation', label: 'workspace:validate' },
        { generation: 0, kind: 'task', label: 'checker:build' },
        { generation: 0, kind: 'command', label: 'command-a' },
        { generation: 1, kind: 'preparation', label: 'workspace:validate' },
        { generation: 1, kind: 'task', label: 'checker:typecheck' },
        { generation: 1, kind: 'command', label: 'command-b' },
        { generation: 2, kind: 'preparation', label: 'workspace:validate' },
        { generation: 2, kind: 'task', label: 'checker:build' },
      ]);
      expect(
        plan.tasks.filter((task) => task.issueTask === 'graph:materialize'),
      ).toHaveLength(0);
      for (const checker of plan.tasks) {
        if (!checker.issueTask.startsWith('checker:')) continue;
        expect(checker.requiresSuccessOf).toHaveLength(1);
        expect(
          plan.tasks.find((task) => task.id === checker.requiresSuccessOf?.[0])
            ?.generation,
        ).toBe(checker.generation);
      }
    });
  });

  it('does not add a materializer to a segment without generated-file consumers', async () => {
    await withConfigFixture(async (config) => {
      config.pipelines = {
        demo: ['graph:check', 'source:check', 'proof:check'],
      };
      const plan = createExecutionPlan(config, 'demo');
      expect(
        plan.tasks.some((task) => task.issueTask === 'graph:materialize'),
      ).toBe(false);
    });
  });

  it('runs core:analyze before graph:materialize and reuses Stage B1 ownership facts without recomputing them', async () => {
    await withPreflightFixture(async ({ config, preflight, runPlan }) => {
      const plan = createDefaultExecutionPlan(config);
      const ownershipSpy = vi.spyOn(
        preflight.providers.ownership,
        'getOwnershipProjection',
      );
      const phases: string[] = [];
      recordTaskPhases(
        findTaskByIssueTask(plan.tasks, 'core:analyze'),
        'core:analyze',
        phases,
      );
      recordTaskPhases(
        findTaskByIssueTask(plan.tasks, 'graph:materialize'),
        'graph:materialize',
        phases,
      );
      for (const task of plan.tasks) {
        if (task.kind === 'task') task.run = passTaskRun;
      }

      const result = await runPlan(plan);
      expect(result.passed).toBe(true);
      expect(phases).toEqual([
        'core:analyze:start',
        'core:analyze:end',
        'graph:materialize:start',
        'graph:materialize:end',
      ]);
      // Stage B1 runs in core:analyze and BuildGraphCore reuses the cached promise
      expect(ownershipSpy).toHaveBeenCalledTimes(2);
      expect(ownershipSpy.mock.results[0]?.value).toBe(
        ownershipSpy.mock.results[1]?.value,
      );
    });
  });

  it('records LIMINA_CORE_ANALYZE_FAILED and blocks graph:materialize and downstream tasks when core:analyze fails', async () => {
    await withPreflightFixture(async ({ config, preflight, runPlan }) => {
      const plan = createDefaultExecutionPlan(config);
      vi.spyOn(preflight, 'ensureCoreAnalysisPrepared').mockRejectedValue(
        new Error('simulated core analysis failure'),
      );
      const coreAnalysis = findTaskByIssueTask(plan.tasks, 'core:analyze');
      const materializer = findTaskByIssueTask(plan.tasks, 'graph:materialize');
      const [{ run: materializerRun }] = stubTasksWithSpies(
        plan.tasks,
        (task) => task.id === materializer.id,
      );
      const userRuns = stubTasksWithSpies(plan.tasks);

      const result = await runPlan(plan);
      expect(result.passed).toBe(false);
      expect(materializerRun).not.toHaveBeenCalled();
      for (const { run } of userRuns) expect(run).not.toHaveBeenCalled();
      const coreResult = result.results.find(
        (entry) => entry.id === coreAnalysis.id,
      );
      expect(coreResult?.status).toBe('failed');
      expect(coreResult?.issues).toContainEqual(
        expect.objectContaining({
          code: 'LIMINA_CORE_ANALYZE_FAILED',
          task: 'core:analyze',
        }),
      );
      expect(
        result.results.find((entry) => entry.id === materializer.id)?.status,
      ).toBe('blocked');
      for (const { task } of userRuns) {
        expect(
          result.results.find((entry) => entry.id === task.id)?.status,
        ).toBe('blocked');
      }
    });
  });

  it('holds graph consumers until final materialization finishes', async () => {
    await withPreflightFixture(async ({ config, runPlan }) => {
      const plan = createDefaultExecutionPlan(config);
      const materializerStarted = deferred<void>();
      const releaseMaterializer = deferred<void>();
      findTaskByIssueTask(plan.tasks, 'graph:materialize').run = async () => {
        materializerStarted.resolve();
        await releaseMaterializer.promise;
        return { issues: [], status: 'passed' };
      };
      const userRuns = stubTasksWithSpies(plan.tasks);

      const execution = runPlan(plan);
      try {
        await Promise.race([
          materializerStarted.promise,
          (async () => {
            await execution;
            throw new Error('Execution completed before materialization.');
          })(),
        ]);
        for (const { run } of userRuns) {
          expect(run).not.toHaveBeenCalled();
        }
      } finally {
        releaseMaterializer.resolve();
        await expect(execution).resolves.toMatchObject({ passed: true });
      }

      for (const { run } of userRuns) expect(run).toHaveBeenCalledOnce();
    });
  });

  it('runs graph and proof checks concurrently with checker:build once the complete graph is ready', async () => {
    await withPreflightFixture(async ({ config, preflight, runPlan }) => {
      const plan = createDefaultExecutionPlan(config);
      const buildStarted = deferred<void>();
      const releaseBuild = deferred<void>();
      const graphFinished = deferred<void>();
      const proofFinished = deferred<void>();
      vi.spyOn(preflight, 'requiresPostBuildGraphFinalization').mockReturnValue(
        false,
      );
      findTaskByIssueTask(plan.tasks, 'graph:materialize').run = passTaskRun;
      findTaskByIssueTask(plan.tasks, 'checker:build').run = async () => {
        buildStarted.resolve();
        await releaseBuild.promise;
        return { issues: [], status: 'passed' };
      };
      findTaskByIssueTask(plan.tasks, 'graph:check').run = async () => {
        graphFinished.resolve();
        return { issues: [], status: 'passed' };
      };
      findTaskByIssueTask(plan.tasks, 'proof:check').run = async () => {
        proofFinished.resolve();
        return { issues: [], status: 'passed' };
      };
      findTaskByIssueTask(plan.tasks, 'source:check').run = passTaskRun;
      findTaskByIssueTask(plan.tasks, 'checker:typecheck').run = async () => ({
        issues: [],
        status: 'disabled',
      });

      const execution = runPlan(plan);
      try {
        await Promise.all([
          buildStarted.promise,
          graphFinished.promise,
          proofFinished.promise,
        ]);
      } finally {
        releaseBuild.resolve();
      }
      await expect(execution).resolves.toMatchObject({ passed: true });
    });
  });

  it('holds and blocks downstream checks on checker:build when post-build graph finalization is required', async () => {
    await withPreflightFixture(async ({ config, preflight, runPlan }) => {
      const plan = createDefaultExecutionPlan(config);
      vi.spyOn(preflight, 'requiresPostBuildGraphFinalization').mockReturnValue(
        true,
      );
      findTaskByIssueTask(plan.tasks, 'graph:materialize').run = passTaskRun;
      const build = findTaskByIssueTask(plan.tasks, 'checker:build');
      build.run = async () => ({ issues: [], status: 'failed' });
      const downstreamRuns = stubTasksWithSpies(
        plan.tasks,
        (task) => task.kind === 'task' && task.issueTask !== 'checker:build',
      );

      const result = await runPlan(plan);
      expect(result.passed).toBe(false);
      expect(result.outcome).toMatchObject({
        blocker: { id: build.id },
        state: 'blocked',
      });
      for (const { run, task } of downstreamRuns) {
        expect(run).not.toHaveBeenCalled();
        expect(
          result.results.find((entry) => entry.id === task.id),
        ).toMatchObject({ status: 'blocked' });
      }
    });
  });

  it('defers provider disposal while concurrent governance tasks retain active providers', async () => {
    await withPreflightFixture(async ({ preflight }) => {
      const disposeSpy = vi.spyOn(preflight.providers, 'dispose');
      const release = preflight.retainActiveProviders();
      await preflight.ensureGeneratedArtifactsMaterialized();
      await preflight.refreshAfterManagedOutputs('complete');
      expect(disposeSpy).not.toHaveBeenCalled();
      release();
      expect(disposeSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('rejects empty named pipelines before any execution object exists', async () => {
    await withConfigFixture(async (config) => {
      config.pipelines = { demo: [] };
      expect(() => createExecutionPlan(config, 'demo')).toThrow(
        'Pipeline "demo" must contain at least one step.',
      );
    });
  });

  it('keeps labels separate from stable task and issue identities', async () => {
    await withConfigFixture(async (config) => {
      config.pipelines = {
        demo: [
          { args: ['--flag'], command: 'custom-script', type: 'command' },
          { args: ['--flag'], command: 'custom-script', type: 'command' },
        ],
      };
      const commands = createExecutionPlan(config, 'demo').tasks;
      expect(commands.map((task) => task.label)).toEqual([
        'custom-script --flag',
        'custom-script --flag',
      ]);
      expect(commands.map((task) => task.issueTask)).toEqual([
        'command',
        'command',
      ]);
      expect(commands[0]!.id).not.toBe(commands[1]!.id);
    });
  });

  it.each([
    { knip: undefined, canShare: true },
    { knip: false, canShare: true },
    { knip: true, canShare: false },
    { knip: { root: {} }, canShare: false },
  ])(
    'shares the source manifest read only when Knip is disabled ($knip)',
    async ({ knip, canShare }) => {
      await withConfigFixture(async ({ configPath, rootDir }) => {
        const source = knip === undefined ? {} : { source: { knip } };
        await writeText(
          configPath,
          `export default ${JSON.stringify(source)};`,
        );
        const config = await loadConfig({ configPath, cwd: rootDir });
        const { tasks } = createDefaultExecutionPlan(config);
        const task = findTaskByIssueTask(tasks, 'source:check');
        const locks = new ResourceLockSet();
        locks.acquire(task.id, task.resources);
        for (const name of ['graph:check', 'proof:check']) {
          expect(
            locks.canAcquire(findTaskByIssueTask(tasks, name).resources),
          ).toBe(canShare);
        }
        for (const name of [
          'graph:materialize',
          'checker:build',
          'checker:typecheck',
        ]) {
          expect(
            locks.canAcquire(findTaskByIssueTask(tasks, name).resources),
          ).toBe(false);
        }
        expect(locks.canAcquire({ write: ['workspace:manifest'] })).toBe(false);
        expect(locks.canAcquire({ exclusive: ['repository:snapshot'] })).toBe(
          false,
        );
      });
    },
  );

  it('uses repository and manifest barriers conservatively', async () => {
    await withConfigFixture(async (config) => {
      config.pipelines = {
        demo: [
          'source:check',
          'checker:build',
          'graph:prepare',
          'package:check',
          { command: 'unknown-command', type: 'command' },
        ],
      };
      const plan = createExecutionPlan(config, 'demo');
      const source = findTaskByIssueTask(plan.tasks, 'source:check');
      const otherRepoTasks = plan.tasks.filter(
        (task) => task.kind !== 'command' && task.issueTask !== 'source:check',
      );
      expect(source.resources.read).toContain('repository:snapshot');
      expect(source.resources.write).toContain('workspace:manifest');
      for (const task of otherRepoTasks) {
        expect(task.resources.read).toContain('repository:snapshot');
        expect(task.resources.read).toContain('workspace:manifest');
      }
      const graphPrepare = findTaskByIssueTask(plan.tasks, 'graph:prepare');
      expect(graphPrepare.resources.write ?? []).not.toContain(
        'workspace:generated-files',
      );

      const locks = new ResourceLockSet();
      locks.acquire(source.id, source.resources);
      for (const task of otherRepoTasks) {
        expect(locks.canAcquire(task.resources)).toBe(false);
      }
      const command = plan.tasks.find((task) => task.kind === 'command')!;
      expect(locks.canAcquire(command.resources)).toBe(false);
    });
  });
});

describe('runPipeline', () => {
  it.each(['source:check', 'checker:typecheck', 'release:check'] as const)(
    'recognizes %s as a built-in task',
    (name) => {
      expect(normalizePipelineStep(name)).toEqual({ name, type: 'task' });
    },
  );

  it('does not recognize removed task orchestrator checks as built-in tasks', () => {
    expect(normalizePipelineStep('nx:check')).toEqual({
      args: [],
      command: 'nx:check',
      type: 'command',
    });
  });

  it('reports missing user pipeline config with a config hint', async () => {
    await withConfigFixture(async (config) => {
      await expect(runPipeline(config, 'missing')).rejects.toThrow(
        /Pipeline instruction "missing" was not found\.\nDefine it in limina\.config\.mjs under the "pipelines" field/u,
      );
    });
  });

  it('runs the built-in default check pipeline without configured pipelines', async () => {
    await withConfigFixture(async (config) => {
      const { chunks, flow } = createFlow();

      config.regions = {
        checkers: {
          'svelte-check': { include: ['tsconfig.svelte.json'] },
          tsc: { include: ['tsconfig.json'] },
        },
      };

      await expect(runDefaultCheck(config, { flow })).resolves.toBe(true);

      expect(chunks).toContain('[start] workspace validate\n');
      expect(chunks.join('')).not.toContain('default check');
      expectChunksContain(chunks, [
        'build checker execution: (none)',
        'framework checker execution: (none)',
        'source graph: (none)',
        'no source graph: (none)',
        '[start] graph check',
        '[start] checker build',
      ]);
      expect(chunks.some((chunk) => chunk.includes('[skip] skipped:'))).toBe(
        false,
      );
    });
  });

  it('renders default check task tree before auto checker discovery resolves', async () => {
    await withConfigFixture(async (config) => {
      const { chunks, flow } = createTtyFlow();
      const generatedGraphStarted = deferred<void>();
      const releaseGeneratedGraph = deferred<void>();
      const generatedGraphProvider = vi.fn(async () => {
        generatedGraphStarted.resolve();
        await releaseGeneratedGraph.promise;
        throw new Error('delayed generated graph');
      });
      const check = runDefaultCheck(config, {
        flow,
        generatedGraphProvider,
      });

      try {
        // Workspace validation and snapshot I/O can outlast waitFor's default
        // deadline. Observe discovery starting while its result is still held.
        await Promise.race([
          generatedGraphStarted.promise,
          (async () => {
            await check;
            throw new Error(
              'Default check completed before generated graph discovery started.',
            );
          })(),
        ]);

        const output = chunks.join('');
        for (const label of [
          '◇    graph check\n',
          '◇    source check\n',
          '◇    proof check\n',
          '◇    checker check\n',
          'core analyze',
        ]) {
          expect(output).toContain(label);
        }
        expect(output).not.toContain('◇    checker build\n');
        expect(output).not.toContain('◇    checker typecheck\n');
        expect(output).toContain(
          'limina check preparing · prepare reference graph',
        );
        expect(output).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] {4}prepare reference graph\n/u);
        expect(output).toMatch(
          /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] {6}materialize complete reference graph\n/u,
        );
        expect(generatedGraphProvider).toHaveBeenCalledTimes(1);
      } finally {
        releaseGeneratedGraph.resolve();
        await expect(check).resolves.toBe(false);
      }
    });
  });

  it('passes all command steps in order', async () => {
    await withConfigFixture(async (config) => {
      const { chunks, flow } = createFlow();

      config.pipelines = {
        demo: [
          nodeCommandStep('process.exit(0)'),
          nodeCommandStep('process.exit(0)'),
        ],
      };

      await expect(runPipeline(config, 'demo', { flow })).resolves.toBe(true);
      expect(
        chunks.filter((chunk) => chunk.includes('[pass] command:')).length,
      ).toBe(2);
    });
  });

  it('shares generated graph preflight between built-in tasks', async () => {
    await assertPreflightGeneratedGraphCalls(
      ['graph:prepare', 'graph:prepare'],
      1,
    );
  });

  it('shares generated graph preflight across graph, source, proof, and checker tasks', async () => {
    await withPassingCheckFixture(async (config) => {
      const core = createAnalysisProviders(config);
      const generatedGraphProvider = vi.fn(() => core.buildGraph.getGraph());
      const { plan, recorder } = await createRecordedDemoPipeline(config, {
        writeInitialSnapshot: true,
      });

      await expect(
        runPipeline(config, 'demo', {
          checkRunRecorder: recorder,
          executionPlan: plan,
          generatedGraphProvider,
          providers: core,
        }),
      ).resolves.toBe(true);

      expect(generatedGraphProvider).toHaveBeenCalledTimes(1);
      const snapshot = await readCheckIssueSnapshot(config.rootDir);
      const sourceSnapshot = await readSourceIssueSnapshot(config.rootDir);

      expect(snapshot).toMatchObject({
        run: {
          result: 'passed',
          tasks: [
            {
              issueTask: 'workspace:validate',
              kind: 'preparation',
              state: 'passed',
            },
            {
              checkItems: expectPassedCheckItem('reference completeness'),
              label: 'graph:check',
            },
            {
              checkItems: expectPassedCheckItem('source import authority'),
              label: 'source:check',
            },
            {
              checkItems: expectPassedCheckItem('source coverage'),
              label: 'proof:check',
            },
            {
              checkItems: expectPassedCheckItem('tsc checker entry'),
              label: 'checker:build',
            },
          ],
        },
      });
      expect(sourceSnapshot).toMatchObject({
        issues: [],
        status: 'completed',
      });

      const proofTask = snapshot?.run?.tasks.find(
        (task) => task.label === 'proof:check',
      );
      if (!proofTask?.checkItems) {
        throw new Error('Expected proof:check to record check items.');
      }

      const proofItemTotal = proofTask.checkItems.reduce(
        (total, item) =>
          item.itemKind === 'phase' ? total : total + (item.checksTotal ?? 1),
        0,
      );

      expect(proofTask.checksPassed).toBe(proofItemTotal);
      expect(proofTask.checksTotal).toBe(proofItemTotal);
      expect(
        proofTask.checkItems.some(
          (item) =>
            item.itemKind === 'phase' && item.name === 'prepare proof inputs',
        ),
      ).toBe(true);
    });
  });

  it('isolates an enabled Knip dependency failure from independent builtin tasks', async () => {
    await withPassingCheckFixture(async (config) => {
      config.source = { knip: true };
      config.pipelines = {
        demo: ['graph:check', 'source:check', 'proof:check'],
      };
      const core = createAnalysisProviders(config);
      const generatedGraphProvider = vi.fn(() => core.buildGraph.getGraph());
      const resolveKnipCliPath = vi.fn(() => {
        throw new LiminaOptionalToolMissingError({
          command: 'source check',
          error: new Error('Cannot find package "knip"'),
          packageName: 'knip',
        });
      });
      const plan = createExecutionPlan(config, 'demo', {
        resolveKnipCliPath,
      });

      const execution = await runPipelineWithResult(config, 'demo', {
        executionPlan: plan,
        generatedGraphProvider,
        providers: core,
        resolveKnipCliPath,
      });
      const statuses = new Map(
        execution.results.map((result) => [result.label, result.status]),
      );

      expect(statuses.get('graph:check')).toBe('passed');
      expect(statuses.get('proof:check')).toBe('passed');
      expect(statuses.get('source:check')).toBe('failed');
      expect(resolveKnipCliPath).toHaveBeenCalledOnce();
      expect(plan.tasks.filter((task) => task.kind === 'task')).toHaveLength(3);
      expect(plan.tasks.some((task) => task.label.includes('knip'))).toBe(
        false,
      );
      const expectedIssues = [
        expect.objectContaining({
          code: 'LIMINA_SOURCE_CHECK_FAILED',
          reason: expect.stringContaining('Missing Limina runtime dependency:'),
          task: 'source:check',
        }),
      ];
      expect(execution.issues).toEqual(expect.arrayContaining(expectedIssues));
    });
  });

  it('writes an unexcluded overlap failure through the pre-validation namespace', async () => {
    await withConfigFixture(async (config) => {
      config.pipelines = { demo: ['source:check'] };
      await writeFiles(config.rootDir, {
        'app/package.json': stringifyJson({
          name: '@example/app',
          private: true,
        }),
        'app/pnpm-workspace.yaml': 'packages: []\n',
        'pnpm-workspace.yaml': 'packages:\n  - app\n',
      });
      const { plan, recorder } = await createRecordedDemoPipeline(config);

      await expect(
        runPipeline(config, 'demo', {
          checkRunRecorder: recorder,
          executionPlan: plan,
        }),
      ).resolves.toBe(false);

      expect(await readCheckIssueSnapshot(config.rootDir)).toMatchObject({
        issues: [
          {
            code: 'LIMINA_WORKSPACE_REGION_OVERLAP',
            filePath: 'app/pnpm-workspace.yaml',
            task: 'workspace:validate',
          },
        ],
        run: {
          result: 'blocked',
          tasks: [
            { issueTask: 'workspace:validate', state: 'failed' },
            { issueTask: 'source:check', state: 'blocked' },
          ],
        },
        status: 'completed',
        version: CHECK_ISSUE_SNAPSHOT_VERSION,
      });
    });
  });

  it('invalidates generated graph preflight after command steps', async () => {
    await assertPreflightGeneratedGraphCalls(
      ['graph:prepare', nodeCommandStep('process.exit(0)'), 'graph:prepare'],
      2,
    );
  });

  it('passes package selection to package-aware built-in tasks', async () => {
    await withConfigFixture(async (config) => {
      const validOutputDirectory = await createOutputPackage(
        config.rootDir,
        '@example/valid',
        "import '@example/dep';\n",
      );
      const invalidOutputDirectory = await createOutputPackage(
        config.rootDir,
        '@example/invalid',
        "import 'node:fs';\n",
      );

      config.package = {
        entries: [
          {
            checks: ['boundary'],
            name: '@example/valid',
            outDir: validOutputDirectory,
          },
          {
            checks: ['boundary'],
            name: '@example/invalid',
            outDir: invalidOutputDirectory,
          },
        ],
      };
      config.pipelines = { publish: ['package:check'] };

      await expect(
        runPipeline(config, 'publish', { packageNames: ['@example/valid'] }),
      ).resolves.toBe(true);
    });
  });

  it('collapses successful interactive command output', async () => {
    await withConfigFixture(async (config) => {
      const { chunks, flow } = createTtyFlow();
      config.pipelines = { demo: [COMMAND_DETAIL_STEP] };

      await expect(runPipeline(config, 'demo', { flow })).resolves.toBe(true);

      expectChunksContain(chunks, [
        '◇    command: ',
        'command detail',
        '\u{1B}[J',
        `${green('◆')}    command: `,
      ]);
      expect(
        chunks.some((chunk) => chunk.includes('\u{1B}[H\u{1B}[2J\u{1B}[3J')),
      ).toBe(false);
    });
  });

  it('omits interactive command output in check-flow mode', async () => {
    await withConfigFixture(async (config) => {
      const { chunks, flow } = createTtyFlow('check');
      config.pipelines = { demo: [COMMAND_DETAIL_STEP] };

      await expect(runPipeline(config, 'demo', { flow })).resolves.toBe(true);

      expect(chunks.some((chunk) => chunk.includes('command detail'))).toBe(
        false,
      );
      expect(
        chunks.some(
          (chunk) =>
            chunk.includes(green('◆')) && chunk.includes('command execution'),
        ),
      ).toBe(true);
    });
  });

  it('marks the blocking step and skips remaining steps on failure', async () => {
    await withConfigFixture(async (config) => {
      const { chunks, flow } = createFlow();

      config.pipelines = {
        demo: [
          nodeCommandStep('process.exit(1)'),
          nodeCommandStep('process.exit(0)'),
        ],
      };

      await expect(runPipeline(config, 'demo', { flow })).resolves.toBe(false);

      expectChunksContain(chunks, [
        '[fail] command:',
        '[skip] command:',
        'skipped after',
      ]);
    });
  });

  it('records blocked result and skipped tasks after a failed command step', async () => {
    await withConfigFixture(async (config) => {
      config.pipelines = {
        demo: [
          nodeCommandStep('process.exit(1)'),
          nodeCommandStep('process.exit(0)'),
        ],
      };

      const { plan, recorder } = await createRecordedDemoPipeline(config, {
        writeInitialSnapshot: true,
      });
      const plannedTasks = describePipeline(plan);

      await expect(
        runPipeline(config, 'demo', {
          checkRunRecorder: recorder,
          executionPlan: plan,
        }),
      ).resolves.toBe(false);

      const snapshot = await readCheckIssueSnapshot(config.rootDir);

      expect(snapshot?.issues).toHaveLength(1);
      expect(snapshot?.issues[0]).toMatchObject({
        code: 'LIMINA_COMMAND_FAILED',
        task: 'command',
      });
      expect(snapshot?.run).toMatchObject({
        blockedBy: { label: plannedTasks[0]?.label },
        result: 'blocked',
        tasks: [
          { label: plannedTasks[0]?.label, state: 'failed' },
          { label: plannedTasks[1]?.label, state: 'skipped' },
        ],
      });
    });
  });

  it('preserves the completed check when capability reporting and its warning fail', async () => {
    await withConfigFixture(async (config) => {
      const { flow } = createFlow();
      const plan = createDefaultExecutionPlan(config);
      const recorder = createCheckRunRecorder({
        command: 'limina check',
        plannedTasks: plan.tasks,
        rootDir: config.rootDir,
      });
      vi.spyOn(flow, 'info').mockImplementation((message) => {
        if (message.startsWith('checker capability summary:')) {
          throw new Error('capability reporter failed');
        }
      });
      const warning = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => {
          throw new Error('warning reporter failed');
        });
      try {
        await expect(
          runDefaultCheck(config, {
            checkRunRecorder: recorder,
            executionPlan: plan,
            flow,
          }),
        ).resolves.toBe(true);
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining('capability reporter failed'),
        );
        expect(await readCheckIssueSnapshot(config.rootDir)).toMatchObject({
          run: { result: 'passed' },
          status: 'completed',
        });
      } finally {
        warning.mockRestore();
      }
    });
  });
});

describe('fixed default tasks', () => {
  const domains = [
    [],
    ['graph'],
    ['source'],
    ['proof'],
    ['graph', 'source'],
    ['graph', 'proof'],
    ['source', 'proof'],
    ['graph', 'source', 'proof'],
  ];
  const cases = domains.flatMap((domainList) =>
    [false, true].map((hasScope) => ({ domains: domainList, hasScope })),
  );

  it.each(cases)(
    'keeps all default tasks for $domains (scope=$hasScope)',
    async ({ domains: enabledDomains, hasScope }) => {
      await withConfigFixture(async (config) => {
        if (enabledDomains.includes('graph')) config.graph = { rules: [] };
        if (enabledDomains.includes('source')) config.source = { knip: false };
        if (enabledDomains.includes('proof')) config.proof = { allowlist: [] };
        if (hasScope) {
          config.regions = { scope: { extendNestedPackageScopes: true } };
        }
        const plan = createDefaultExecutionPlan(config);
        const tasks = plan.tasks.filter((task) => task.kind === 'task');
        expect(tasks.map((task) => task.issueTask)).toEqual(
          DEFAULT_ISSUE_TASKS,
        );
        expect(plan.userTaskCount).toBe(5);
        expect(tasks.every((task) => (task.after?.length ?? 0) === 0)).toBe(
          true,
        );
        const preparations = plan.tasks.filter(
          (task) => task.kind === 'preparation',
        );
        expect(preparations.map((task) => task.issueTask)).toEqual([
          'workspace:validate',
          'core:analyze',
          'graph:materialize',
        ]);
        const [validation, coreAnalysis, materializer] = preparations;
        const build = findTaskByIssueTask(tasks, 'checker:build');
        const checks = tasks.filter(
          (task) => task.issueTask !== 'checker:build',
        );
        expect(coreAnalysis!.requiresSuccessOf).toEqual([validation!.id]);
        expect(coreAnalysis!.requiresSuccessOfWhen).toBeUndefined();
        expect(materializer!.requiresSuccessOf).toEqual([coreAnalysis!.id]);
        expect(materializer!.requiresSuccessOfWhen).toBeUndefined();
        expect(build.requiresSuccessOf).toEqual([materializer!.id]);
        expect(
          checks.every(
            (task) =>
              task.requiresSuccessOf?.[0] === materializer!.id &&
              task.requiresSuccessOfWhen?.waitOnlyWhenMatched === true &&
              task.requiresSuccessOfWhen?.tasks.length === 1 &&
              task.requiresSuccessOfWhen?.tasks[0] === build.id,
          ),
        ).toBe(true);
      });
    },
  );

  it('keeps named pipelines and package/release configuration separate from defaults', async () => {
    await withConfigFixture(async (config) => {
      config.pipelines = { explicit: ['proof:check', 'graph:check'] };
      const getDefaultTaskNames = () =>
        createDefaultExecutionPlan(config)
          .tasks.filter((task) => task.kind === 'task')
          .map((task) => task.issueTask);

      expect(getDefaultTaskNames()).toEqual(DEFAULT_ISSUE_TASKS);
      config.package = { entries: [] };
      config.release = { contentHash: { baselineTag: 'latest' } };
      expect(getDefaultTaskNames()).toEqual(DEFAULT_ISSUE_TASKS);

      const explicit = createExecutionPlan(config, 'explicit').tasks.filter(
        (task) => task.kind === 'task',
      );
      expect(explicit.map((task) => task.issueTask)).toEqual([
        'proof:check',
        'graph:check',
      ]);
      expect(explicit[1]!.after).toEqual([explicit[0]!.id]);
    });
  });

  it('expands checker:check step sugar in named pipelines into paired build and typecheck tasks', async () => {
    await withConfigFixture(async (config) => {
      config.pipelines = { composed: ['graph:check', 'checker:check'] };

      const plan = createExecutionPlan(config, 'composed');
      const tasks = plan.tasks.filter((task) => task.kind === 'task');
      expect(tasks.map((task) => task.issueTask)).toEqual([
        'graph:check',
        'checker:build',
        'checker:typecheck',
      ]);
      const [graph, build, typecheck] = tasks;
      expect(build!.after).toEqual([graph!.id]);
      expect(typecheck!.after).toEqual([build!.id]);
      expect(build!.flowGroup?.label).toBe('checker check');
      expect(typecheck!.flowGroup).toEqual(build!.flowGroup);
      expect(typecheck!.requiresSuccessOfWhen?.tasks).toEqual([build!.id]);
    });
  });

  it('groups paired checker tasks under checker check in interactive default flow', async () => {
    await withPassingCheckFixture(async (config) => {
      const { chunks, flow } = createTtyFlow('check');
      const isPassed = await runDefaultCheck(config, { flow });
      expect(isPassed).toBe(true);

      const output = chunks.join('');
      const graphIndex = output.indexOf('graph check');
      const sourceIndex = output.indexOf('source check');
      const proofIndex = output.indexOf('proof check');
      const checkerIndex = output.indexOf('checker check');
      expect(graphIndex).toBeGreaterThan(-1);
      expect(sourceIndex).toBeGreaterThan(graphIndex);
      expect(proofIndex).toBeGreaterThan(sourceIndex);
      expect(checkerIndex).toBeGreaterThan(proofIndex);
      expect(output).not.toContain('disabled: no framework targets');
    });
  });

  it('hides healthy daemon preparation and finalize rows in interactive flow unless verbose or failed', async () => {
    await withPassingCheckFixture(async (config) => {
      const quiet = createTtyFlow('check');
      expect(
        await runDefaultCheck(config, {
          daemonBacked: true,
          flow: quiet.flow,
        }),
      ).toBe(true);
      const quietOutput = quiet.chunks.join('');
      expect(quietOutput).toContain('graph check');
      expect(quietOutput).toContain('checker check');
      expect(quietOutput).toContain(
        'limina check syncing · workspace validate',
      );
      expect(quietOutput).toContain(
        'limina check syncing · prepare reference graph',
      );
      expect(quietOutput).not.toMatch(
        /[◇◆▲⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] {4}(?:workspace validate|core analyze|prepare reference graph|publish analysis cache)/u,
      );

      const verbose = createTtyFlow('check');
      expect(
        await runDefaultCheck(config, {
          daemonBacked: true,
          flow: verbose.flow,
          verbose: true,
        }),
      ).toBe(true);
      const verboseOutput = verbose.chunks.join('');
      expect(verboseOutput).toContain('workspace validate');
      expect(verboseOutput).toContain('core analyze');
      expect(verboseOutput).toContain('prepare reference graph');

      const failedPrep = createTtyFlow('check');
      expect(
        await runDefaultCheck(config, {
          daemonBacked: true,
          flow: failedPrep.flow,
          generatedGraphProvider: () =>
            Promise.reject(new Error('daemon preparation failed')),
        }),
      ).toBe(false);
      const failedOutput = failedPrep.chunks.join('');
      expect(failedOutput).toContain('prepare reference graph');
    });
  });
});

it('counts actual processes once while retaining reused and blocked target identities', () => {
  const producer = createCheckerTargetId(['producer']);
  const consumer = createCheckerTargetId(['consumer']);
  const result = {
    failedTargets: [],
    passed: true,
    projectRootDir: '/workspace',
    reusedTargetResults: [
      {
        configPath: '/workspace/b.json',
        durationMs: 4,
        id: producer,
        status: 0,
      },
    ],
    rootConfigPaths: ['/workspace/b.json'],
    targetResults: [],
  };
  const reused = createCheckerTaskStats(result);
  expect(reused).toMatchObject({
    items: [{ checksTotal: 0, id: producer, status: 'reused' }],
    passed: 0,
    total: 0,
  });
  const blocked = createCheckerTaskStats({
    ...result,
    failedTargets: [
      {
        blockedByTarget: [producer],
        configPath: '/workspace/a.json',
        id: consumer,
      },
    ],
    passed: false,
    reusedTargetResults: [],
    targetOutcomes: [
      { blockedBy: [producer], id: consumer, status: 'blocked' },
    ],
    targetResults: [
      {
        configPath: '/workspace/b.json',
        durationMs: 4,
        id: producer,
        status: 1,
      },
    ],
  });
  expect(blocked.total).toBe(1);
  expect(blocked.passed).toBe(0);
  expect(blocked.items).toContainEqual(
    expect.objectContaining({
      blockedBy: [{ id: producer, name: 'b.json' }],
      checksTotal: 0,
      id: consumer,
      status: 'blocked',
    }),
  );
});
