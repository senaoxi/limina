import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';

interface CodSpeedWorkflow {
  jobs: Record<
    string,
    {
      steps?: {
        name?: string;
        run?: string;
        uses?: string;
        with?: Record<string, string>;
      }[];
    }
  >;
}

function readCodSpeedWorkflow(): CodSpeedWorkflow {
  return parseYaml(
    readFileSync(
      new URL('../../../../.github/workflows/codspeed.yml', import.meta.url),
      'utf8',
    ),
  ) as CodSpeedWorkflow;
}

test('codspeed xyflow fixture job links built Limina, installs with fixture packageManager, builds @xyflow/system, and syncs SvelteKit', (t) => {
  const workflow = readCodSpeedWorkflow();
  const job = workflow.jobs['xyflow-walltime'];
  assert.ok(job?.steps, 'codspeed.yml must define xyflow-walltime');

  const checkoutStep = job.steps.find(
    (entry) => entry.name === 'Checkout xyflow benchmark fixture',
  );
  assert.equal(checkoutStep?.with?.repository, 'senaoxi/xyflow');
  assert.equal(checkoutStep?.with?.ref, 'benchmark/limina');

  const buildIndex = job.steps.findIndex(
    (entry) => entry.run === 'pnpm run build',
  );
  const prepareIndex = job.steps.findIndex(
    (entry) =>
      entry.name === 'Prepare xyflow benchmark fixture outside checkout',
  );
  assert.ok(
    buildIndex !== -1 && prepareIndex > buildIndex,
    'xyflow-walltime must build Limina before preparing the linked xyflow fixture',
  );

  const prepareStep = job.steps[prepareIndex];
  assert.ok(
    prepareStep?.run,
    'xyflow-walltime must define the fixture preparation step',
  );

  if (process.platform === 'win32') return;
  const prepareScript = prepareStep.run;

  const bashExecutable = ['/bin/bash', '/usr/bin/bash'].find((candidate) =>
    existsSync(candidate),
  );
  assert.ok(bashExecutable, 'expected bash executable on POSIX host');

  const mvExecutable = ['/bin/mv', '/usr/bin/mv'].find((candidate) =>
    existsSync(candidate),
  );
  assert.ok(mvExecutable, 'expected mv executable on POSIX host');

  const mkdirExecutable = ['/bin/mkdir', '/usr/bin/mkdir'].find((candidate) =>
    existsSync(candidate),
  );
  assert.ok(mkdirExecutable, 'expected mkdir executable on POSIX host');

  const lnExecutable = ['/bin/ln', '/usr/bin/ln'].find((candidate) =>
    existsSync(candidate),
  );
  assert.ok(lnExecutable, 'expected ln executable on POSIX host');

  interface RecordedInvocation {
    readonly args: string[];
    readonly cwd: string;
    readonly tool: string;
  }

  const writeStub = (filePath: string, toolName: string): void => {
    writeFileSync(
      filePath,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(
  process.env.CAPTURE,
  JSON.stringify({
    tool: ${JSON.stringify(toolName)},
    cwd: fs.realpathSync.native(process.cwd()),
    args: process.argv.slice(2),
  }) + '\\n',
);
`,
    );
    chmodSync(filePath, 0o755);
  };

  const writeForbiddenStub = (filePath: string, toolName: string): void => {
    writeFileSync(
      filePath,
      `#!/usr/bin/env node
process.stderr.write('unexpected invocation of ${toolName}: ' + process.argv.slice(2).join(' ') + '\\n');
process.exit(99);
`,
    );
    chmodSync(filePath, 0o755);
  };

  const runScenario = (options: {
    readonly includeCorepack: boolean;
    readonly packageManager?: string;
    readonly storePath?: string;
  }): {
    readonly calls: RecordedInvocation[];
    readonly fixtureRealpath: string;
    readonly linkedDistributionRealpath: string;
    readonly workspaceDistributionRealpath: string;
  } => {
    const work = mkdtempSync(path.join(tmpdir(), 'limina-codspeed-xyflow-'));
    t.after(() => rmSync(work, { force: true, recursive: true }));

    const workspace = path.join(work, 'workspace');
    const workspaceDistribution = path.join(workspace, 'packages/limina/dist');
    const fixtureCheckout = path.join(workspace, '.xyflow-benchmark-fixture');
    const runnerTemporary = path.join(work, 'runner-temp');
    const bin = path.join(work, 'bin');
    const capture = path.join(work, 'calls.jsonl');

    mkdirSync(workspaceDistribution, { recursive: true });
    mkdirSync(fixtureCheckout, { recursive: true });
    mkdirSync(runnerTemporary, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(capture, '');
    writeFileSync(
      path.join(workspaceDistribution, 'package.json'),
      JSON.stringify({ name: 'limina', version: '0.0.0-test' }),
    );
    writeFileSync(
      path.join(fixtureCheckout, 'package.json'),
      JSON.stringify(
        options.packageManager === undefined
          ? { name: 'xyflow-fixture' }
          : { name: 'xyflow-fixture', packageManager: options.packageManager },
      ),
    );

    symlinkSync(process.execPath, path.join(bin, 'node'));
    symlinkSync(mvExecutable, path.join(bin, 'mv'));
    symlinkSync(mkdirExecutable, path.join(bin, 'mkdir'));
    symlinkSync(lnExecutable, path.join(bin, 'ln'));
    writeForbiddenStub(path.join(bin, 'pnpm'), 'pnpm');
    if (options.includeCorepack) {
      writeStub(path.join(bin, 'corepack'), 'corepack');
      writeForbiddenStub(path.join(bin, 'npm'), 'npm');
    } else {
      writeStub(path.join(bin, 'npm'), 'npm');
    }

    const environment: NodeJS.ProcessEnv = {
      CAPTURE: capture,
      PATH: bin,
      RUNNER_TEMP: runnerTemporary,
    };
    if (options.storePath !== undefined) {
      environment.PNPM_STORE_PATH = options.storePath;
    }

    execFileSync(bashExecutable, ['-c', prepareScript], {
      cwd: workspace,
      encoding: 'utf8',
      env: environment,
      stdio: 'pipe',
    });

    const fixturePath = path.join(runnerTemporary, 'xyflow-fixture');
    const linkedDistribution = path.join(
      runnerTemporary,
      'limina/packages/limina/dist',
    );
    assert.equal(existsSync(fixtureCheckout), false);
    assert.equal(existsSync(fixturePath), true);
    assert.equal(
      existsSync(path.join(linkedDistribution, 'package.json')),
      true,
    );

    const fixtureRealpath = realpathSync.native(fixturePath);
    const linkedDistributionRealpath = realpathSync.native(linkedDistribution);
    const workspaceDistributionRealpath = realpathSync.native(
      workspaceDistribution,
    );
    const calls = readFileSync(capture, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RecordedInvocation);
    return {
      calls,
      fixtureRealpath,
      linkedDistributionRealpath,
      workspaceDistributionRealpath,
    };
  };

  const storePath = '/tmp/limina-codspeed-store/xyflow';
  const corepackRun = runScenario({
    includeCorepack: true,
    packageManager: 'pnpm@12.21.0',
    storePath,
  });
  assert.equal(
    corepackRun.linkedDistributionRealpath,
    corepackRun.workspaceDistributionRealpath,
    'xyflow fixture link target must point to the built Limina dist directory',
  );
  assert.deepEqual(
    corepackRun.calls.map(({ args, tool }) => ({ args, tool })),
    [
      { args: ['prepare', 'pnpm@12.21.0'], tool: 'corepack' },
      { args: ['pnpm', '--version'], tool: 'corepack' },
      {
        args: [
          'pnpm',
          'install',
          '--frozen-lockfile',
          '--ignore-scripts',
          '--store-dir',
          storePath,
        ],
        tool: 'corepack',
      },
      {
        args: ['pnpm', '--filter', '@xyflow/system', 'run', 'build'],
        tool: 'corepack',
      },
      {
        args: [
          'pnpm',
          '--filter',
          '@xyflow/svelte',
          'exec',
          'svelte-kit',
          'sync',
        ],
        tool: 'corepack',
      },
    ],
    'xyflow-walltime corepack sequence',
  );
  for (const call of corepackRun.calls.slice(1)) {
    assert.equal(
      call.cwd,
      corepackRun.fixtureRealpath,
      'xyflow fixture corepack commands must run in fixture directory',
    );
  }

  const npmExecRun = runScenario({
    includeCorepack: false,
    packageManager: 'pnpm@12.21.0+sha512.fixture',
  });
  assert.deepEqual(
    npmExecRun.calls,
    [
      {
        args: [
          'exec',
          '--yes',
          '--package=pnpm@12.21.0',
          '--',
          'pnpm',
          '--version',
        ],
        cwd: npmExecRun.fixtureRealpath,
        tool: 'npm',
      },
      {
        args: [
          'exec',
          '--yes',
          '--package=pnpm@12.21.0',
          '--',
          'pnpm',
          'install',
          '--frozen-lockfile',
          '--ignore-scripts',
        ],
        cwd: npmExecRun.fixtureRealpath,
        tool: 'npm',
      },
      {
        args: [
          'exec',
          '--yes',
          '--package=pnpm@12.21.0',
          '--',
          'pnpm',
          '--filter',
          '@xyflow/system',
          'run',
          'build',
        ],
        cwd: npmExecRun.fixtureRealpath,
        tool: 'npm',
      },
      {
        args: [
          'exec',
          '--yes',
          '--package=pnpm@12.21.0',
          '--',
          'pnpm',
          '--filter',
          '@xyflow/svelte',
          'exec',
          'svelte-kit',
          'sync',
        ],
        cwd: npmExecRun.fixtureRealpath,
        tool: 'npm',
      },
    ],
    'xyflow-walltime npm exec fallback sequence',
  );

  for (const invalidPackageManager of [undefined, 'yarn@4.0.0']) {
    assert.throws(
      () =>
        runScenario({
          includeCorepack: true,
          packageManager: invalidPackageManager,
        }),
      /Expected pnpm packageManager/u,
      'xyflow-walltime must reject invalid fixture packageManager',
    );
  }
});

test('xyflow benchmark runs all cases, restores leaf and producer edits, and uploads failure diagnostics', (t) => {
  const workflow = readCodSpeedWorkflow();
  const uploadStep = workflow.jobs['xyflow-walltime']?.steps?.find((step) =>
    step.uses?.startsWith('actions/upload-artifact@'),
  );
  assert.ok(
    uploadStep?.with?.path,
    'xyflow-walltime must upload benchmark artifacts',
  );
  assert.ok(
    uploadStep.with.path.includes('last-run.json') &&
      uploadStep.with.path.includes('checker-build-diagnostic.log'),
    'xyflow-walltime must upload last-run.json and checker-build-diagnostic.log for failure diagnosis',
  );

  const runScript = path.resolve(import.meta.dirname, 'run.ts');
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');

  const passWork = mkdtempSync(
    path.join(tmpdir(), 'limina-xyflow-bench-pass-'),
  );
  t.after(() => rmSync(passWork, { force: true, recursive: true }));
  const passFixture = path.join(passWork, 'fixture');
  const passOutput = path.join(passWork, 'out');
  const leafPath = path.join(
    passFixture,
    'packages/svelte/src/lib/components/Attribution/Attribution.svelte',
  );
  const producerPath = path.join(
    passFixture,
    'packages/system/src/utils/attribution.ts',
  );
  mkdirSync(path.dirname(leafPath), { recursive: true });
  mkdirSync(path.dirname(producerPath), { recursive: true });
  const leafOriginal = '<p>Synthetic Svelte Attribution</p>\n';
  const producerOriginal =
    'export const handleAttributionWarning = () => {};\n';
  writeFileSync(leafPath, leafOriginal, 'utf8');
  writeFileSync(producerPath, producerOriginal, 'utf8');
  const leafOriginalMtimeMs = statSync(leafPath).mtimeMs;
  const producerOriginalMtimeMs = statSync(producerPath).mtimeMs;
  writeFileSync(
    path.join(passFixture, 'package.json'),
    JSON.stringify({ name: 'synthetic-xyflow-pass', private: true }),
  );
  writeFileSync(
    path.join(passFixture, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        skipLibCheck: true,
        types: [],
      },
      files: ['packages/system/src/utils/attribution.ts'],
    }),
  );
  writeFileSync(
    path.join(passFixture, 'limina.config.mjs'),
    `export default {
  scope: {
    source: {
      include: ['packages/system/src/**/*.ts'],
    },
  },
};\n`,
  );

  const passStdout = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      runScript,
      '--suite',
      'all',
      '--fixture',
      passFixture,
      '--output',
      passOutput,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    },
  );
  const [runDirectoryLine, ...summaryLines] = passStdout.trim().split('\n');
  assert.ok(runDirectoryLine, 'expected output run directory line');
  const summary = JSON.parse(summaryLines.join('\n')) as {
    cases: {
      caseId: string;
      name: string;
      verification: Record<string, unknown>;
    }[];
  };
  assert.deepEqual(
    summary.cases.map((entry) => ({
      caseId: entry.caseId,
      name: entry.name,
    })),
    [
      { caseId: 'graph-prepare-cold', name: 'xyflow graph prepare (cold)' },
      { caseId: 'graph-prepare-warm', name: 'xyflow graph prepare (warm)' },
      { caseId: 'check-cold', name: 'xyflow check (cold)' },
      { caseId: 'check-warm', name: 'xyflow check (warm)' },
      {
        caseId: 'check-edit-leaf',
        name: 'xyflow check (incremental svelte leaf edit)',
      },
      {
        caseId: 'check-edit-producer',
        name: 'xyflow check (incremental producer fan-out edit)',
      },
    ],
  );
  const graphCold = summary.cases[0]!.verification;
  const graphWarm = summary.cases[1]!.verification;
  assert.equal(graphWarm.cacheRevision, graphCold.cacheRevision);
  assert.equal(graphWarm.generatedGraphDigest, graphCold.generatedGraphDigest);
  for (const entry of summary.cases.slice(2)) {
    assert.equal(entry.verification.result, 'passed');
    assert.equal(entry.verification.status, 'completed');
    assert.equal(entry.verification.errorIssues, 0);
  }
  assert.equal(
    readFileSync(leafPath, 'utf8'),
    leafOriginal,
    'check-edit-leaf must restore the edited Svelte file contents',
  );
  assert.ok(
    Math.abs(statSync(leafPath).mtimeMs - leafOriginalMtimeMs) < 1000,
    'check-edit-leaf must restore the edited Svelte file mtime',
  );
  assert.equal(
    readFileSync(producerPath, 'utf8'),
    producerOriginal,
    'check-edit-producer must restore the edited producer file contents',
  );
  assert.ok(
    Math.abs(statSync(producerPath).mtimeMs - producerOriginalMtimeMs) < 1000,
    'check-edit-producer must restore the edited producer file mtime',
  );

  const failWork = mkdtempSync(
    path.join(tmpdir(), 'limina-xyflow-bench-fail-'),
  );
  t.after(() => rmSync(failWork, { force: true, recursive: true }));
  const failFixture = path.join(failWork, 'fixture');
  const failOutput = path.join(failWork, 'out');
  mkdirSync(failFixture, { recursive: true });
  writeFileSync(
    path.join(failFixture, 'package.json'),
    JSON.stringify({ name: 'synthetic-xyflow-failure', private: true }),
  );
  writeFileSync(
    path.join(failFixture, 'limina.config.mjs'),
    "throw new Error('SYNTHETIC_XYFLOW_BENCH_FAILURE');\n",
  );

  let caught: { stderr?: string; status?: number } | undefined;
  try {
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        runScript,
        '--cases',
        'check-cold',
        '--fixture',
        failFixture,
        '--output',
        failOutput,
      ],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: 'pipe',
      },
    );
  } catch (error) {
    caught = error as { stderr?: string; status?: number };
  }
  assert.ok(
    caught,
    'expected bench/xyflow/run.ts to fail on synthetic fixture',
  );
  assert.notEqual(caught.status, 0);
  const stderr = caught.stderr ?? '';
  assert.ok(
    stderr.includes('--- child.log tail ---') &&
      stderr.includes('SYNTHETIC_XYFLOW_BENCH_FAILURE'),
    `expected failure output to include child.log tail and error marker; got:\n${stderr}`,
  );
});
