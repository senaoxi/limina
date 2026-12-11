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

test('codspeed astro fixture job links built Limina, installs with fixture packageManager, and builds Astro', (t) => {
  const workflow = readCodSpeedWorkflow();
  const job = workflow.jobs['astro-check-walltime'];
  assert.ok(job?.steps, 'codspeed.yml must define astro-check-walltime');

  const checkoutStep = job.steps.find(
    (entry) => entry.name === 'Checkout astro benchmark fixture',
  );
  assert.equal(checkoutStep?.with?.repository, 'senaoxi/astro');
  assert.equal(checkoutStep?.with?.ref, 'benchmark/limina');

  const setupStep = job.steps.find(
    (entry) => entry.uses === './.github/actions/setup-env',
  );
  assert.equal(
    setupStep?.with?.['node-version'],
    '24.15.0',
    'astro-check-walltime must select a Node version satisfying Astro engines.node (>=22.23.4)',
  );

  const buildIndex = job.steps.findIndex(
    (entry) => entry.run === 'pnpm run build',
  );
  const prepareIndex = job.steps.findIndex(
    (entry) =>
      entry.name === 'Prepare astro benchmark fixture outside checkout',
  );
  assert.ok(
    buildIndex !== -1 && prepareIndex > buildIndex,
    'astro-check-walltime must build Limina before preparing the linked Astro fixture',
  );

  const prepareStep = job.steps[prepareIndex];
  assert.ok(
    prepareStep?.run,
    'astro-check-walltime must define the fixture preparation step',
  );
  const prepareScript = prepareStep.run;
  assert.equal(
    prepareScript.includes('--pm-on-fail=ignore'),
    false,
    'astro-check-walltime must not force Limina pnpm 12 onto the fixture lockfile',
  );

  if (process.platform === 'win32') return;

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
    const work = mkdtempSync(path.join(tmpdir(), 'limina-codspeed-astro-'));
    t.after(() => rmSync(work, { force: true, recursive: true }));

    const workspace = path.join(work, 'workspace');
    const workspaceDistribution = path.join(workspace, 'packages/limina/dist');
    const fixtureCheckout = path.join(workspace, '.astro-benchmark-fixture');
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
          ? { name: 'astro-fixture' }
          : { name: 'astro-fixture', packageManager: options.packageManager },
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

    const fixturePath = path.join(runnerTemporary, 'astro-fixture');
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

  const storePath = '/tmp/limina-codspeed-store/astro';
  const corepackRun = runScenario({
    includeCorepack: true,
    packageManager: 'pnpm@11.29.0+sha512.fixture',
    storePath,
  });
  assert.equal(
    corepackRun.linkedDistributionRealpath,
    corepackRun.workspaceDistributionRealpath,
    'astro fixture link target must point to the built Limina dist directory',
  );
  assert.deepEqual(
    corepackRun.calls.map(({ args, tool }) => ({ args, tool })),
    [
      { args: ['prepare', 'pnpm@11.29.0+sha512.fixture'], tool: 'corepack' },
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
      { args: ['pnpm', 'run', 'build:ci'], tool: 'corepack' },
      {
        args: [
          'pnpm',
          '-r',
          '--filter=astro',
          '--filter=create-astro',
          '--filter=@astrojs/*',
          'exec',
          'sh',
          '-c',
          '[ ! -f tsconfig.build.json ] || tsc -b tsconfig.build.json',
        ],
        tool: 'corepack',
      },
    ],
    'astro-check-walltime corepack sequence',
  );
  for (const call of corepackRun.calls.slice(1)) {
    assert.equal(
      call.cwd,
      corepackRun.fixtureRealpath,
      'astro fixture corepack commands must run in fixture directory',
    );
  }

  const npmExecRun = runScenario({
    includeCorepack: false,
    packageManager: 'pnpm@11.29.0+sha512.fixture',
  });
  assert.deepEqual(
    npmExecRun.calls,
    [
      {
        args: [
          'exec',
          '--yes',
          '--package=pnpm@11.29.0',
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
          '--package=pnpm@11.29.0',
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
          '--package=pnpm@11.29.0',
          '--',
          'pnpm',
          'run',
          'build:ci',
        ],
        cwd: npmExecRun.fixtureRealpath,
        tool: 'npm',
      },
      {
        args: [
          'exec',
          '--yes',
          '--package=pnpm@11.29.0',
          '--',
          'pnpm',
          '-r',
          '--filter=astro',
          '--filter=create-astro',
          '--filter=@astrojs/*',
          'exec',
          'sh',
          '-c',
          '[ ! -f tsconfig.build.json ] || tsc -b tsconfig.build.json',
        ],
        cwd: npmExecRun.fixtureRealpath,
        tool: 'npm',
      },
    ],
    'astro-check-walltime npm exec fallback sequence',
  );

  for (const invalidPackageManager of [undefined, 'yarn@4.0.0']) {
    assert.throws(
      () =>
        runScenario({
          includeCorepack: true,
          packageManager: invalidPackageManager,
        }),
      /Expected pnpm packageManager/u,
      'astro-check-walltime must reject invalid fixture packageManager',
    );
  }
});

test('astro benchmark runs check cases, restores leaf edit, and uploads failure diagnostics', (t) => {
  const workflow = readCodSpeedWorkflow();
  const uploadStep = workflow.jobs['astro-check-walltime']?.steps?.find(
    (step) => step.uses?.startsWith('actions/upload-artifact@'),
  );
  assert.ok(
    uploadStep?.with?.path,
    'astro-check-walltime must upload benchmark artifacts',
  );
  assert.ok(
    uploadStep.with.path.includes('last-run.json') &&
      uploadStep.with.path.includes('checker-build-diagnostic.log'),
    'astro-check-walltime must upload last-run.json and checker-build-diagnostic.log for failure diagnosis',
  );

  const runScript = path.resolve(import.meta.dirname, 'run.ts');
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');

  // Exercise cold, warm, and leaf-edit verification with a real semantic task and no persistent cache.
  const passWork = mkdtempSync(path.join(tmpdir(), 'limina-astro-bench-pass-'));
  t.after(() => rmSync(passWork, { force: true, recursive: true }));
  const passFixture = path.join(passWork, 'fixture');
  const passOutput = path.join(passWork, 'out');
  const environmentCapturePath = path.join(passWork, 'child-env.json');
  const parentPnpmBin = path.join(passWork, 'parent-pnpm-bin');
  const leafPath = path.join(passFixture, 'examples/blog/src/consts.ts');
  mkdirSync(path.dirname(leafPath), { recursive: true });
  mkdirSync(parentPnpmBin, { recursive: true });
  const parentPnpmEntry = path.join(parentPnpmBin, 'pnpm.cjs');
  writeFileSync(parentPnpmEntry, '// synthetic parent pnpm binary\n', 'utf8');
  const leafOriginal = "export const SITE_TITLE = 'Synthetic Astro';\n";
  writeFileSync(leafPath, leafOriginal, 'utf8');
  const leafOriginalMtimeMs = statSync(leafPath).mtimeMs;
  writeFileSync(
    path.join(passFixture, 'package.json'),
    JSON.stringify({ name: 'synthetic-astro-pass', private: true }),
  );
  writeFileSync(
    path.join(passFixture, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { noLib: true, types: [] },
      files: ['examples/blog/src/consts.ts'],
    }),
  );
  const captureEnvironment = `
const { writeFileSync } = require('node:fs');
const leakedKeys = Object.keys(process.env).filter((key) =>
  /^(?:INIT_CWD$|PNPM_PACKAGE_NAME$|NPM_|PNPM_CONFIG_)/i.test(key),
);
writeFileSync(${JSON.stringify(environmentCapturePath)}, JSON.stringify({
  path: process.env.PATH ?? '',
  nodeOptions: process.env.NODE_OPTIONS ?? '',
  leakedKeys,
}));
`;
  writeFileSync(
    path.join(passFixture, 'limina.config.mjs'),
    `export default {
  cache: false,
  pipelines: {
    'astro-pilot': [
      {
        type: 'command',
        command: process.execPath,
        args: ['-e', ${JSON.stringify(captureEnvironment)}],
      },
      'graph:prepare',
    ],
  },
};\n`,
  );

  const repoBin = path.join(repoRoot, 'node_modules/.bin');
  const nodeBin = path.dirname(process.execPath);
  const environmentOverrides = {
    Init_Cwd: repoRoot,
    PATH: [repoBin, parentPnpmBin, nodeBin, process.env.PATH]
      .filter(Boolean)
      .join(path.delimiter),
    Pnpm_Package_Name: '@limina/monorepo',
    npm_execpath: parentPnpmEntry,
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'error',
  };
  // Node keeps the lexicographically first spelling of each key on Windows.
  const overriddenKeys = new Set(
    Object.keys(environmentOverrides).map((key) => key.toLowerCase()),
  );
  const inheritedEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !overriddenKeys.has(key.toLowerCase()),
    ),
  );
  const passStdout = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      runScript,
      '--suite',
      'check',
      '--fixture',
      passFixture,
      '--output',
      passOutput,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...inheritedEnvironment, ...environmentOverrides },
      stdio: 'pipe',
    },
  );
  const capturedEnvironment = JSON.parse(
    readFileSync(environmentCapturePath, 'utf8'),
  ) as {
    leakedKeys: string[];
    nodeOptions: string;
    path: string;
  };
  assert.deepEqual(
    capturedEnvironment.leakedKeys,
    [],
    'astro child environment must not inherit leaked parent npm/pnpm lifecycle vars',
  );
  assert.equal(capturedEnvironment.nodeOptions, '--max-old-space-size=8192');
  const capturedPathEntries = new Set(
    capturedEnvironment.path.split(path.delimiter),
  );
  assert.equal(
    capturedPathEntries.has(repoBin),
    false,
    'astro child PATH must not include Limina repo node_modules/.bin',
  );
  assert.equal(
    capturedPathEntries.has(parentPnpmBin),
    false,
    'astro child PATH must not include parent pnpm bin directory',
  );
  assert.ok(
    capturedPathEntries.has(nodeBin),
    'astro child PATH must keep Node',
  );
  const [runDirectoryLine, ...summaryLines] = passStdout.trim().split('\n');
  assert.ok(runDirectoryLine, 'expected output run directory line');
  const summary = JSON.parse(summaryLines.join('\n')) as {
    cases: {
      caseId: string;
      name: string;
      verification: {
        cacheRevision: string | null;
        errorIssues: number;
        passedTasks: number;
        result: string;
        startedAt: string;
        status: string;
      };
    }[];
  };
  assert.deepEqual(
    summary.cases.map((entry) => ({
      caseId: entry.caseId,
      errorIssues: entry.verification.errorIssues,
      name: entry.name,
      result: entry.verification.result,
      status: entry.verification.status,
    })),
    [
      {
        caseId: 'check-cold',
        errorIssues: 0,
        name: 'astro check (cold)',
        result: 'passed',
        status: 'completed',
      },
      {
        caseId: 'check-warm',
        errorIssues: 0,
        name: 'astro check (warm)',
        result: 'passed',
        status: 'completed',
      },
      {
        caseId: 'check-edit-leaf',
        errorIssues: 0,
        name: 'astro check (incremental leaf edit)',
        result: 'passed',
        status: 'completed',
      },
    ],
  );
  for (const { caseId, verification } of summary.cases) {
    assert.equal(
      verification.passedTasks,
      3,
      `${caseId} must pass workspace validation and both pipeline steps`,
    );
    assert.equal(
      verification.cacheRevision,
      null,
      `${caseId} must record the missing cache`,
    );
  }
  assert.equal(
    readFileSync(leafPath, 'utf8'),
    leafOriginal,
    'check-edit-leaf must restore the edited file contents',
  );
  assert.ok(
    Math.abs(statSync(leafPath).mtimeMs - leafOriginalMtimeMs) < 1000,
    'check-edit-leaf must restore the edited file mtime',
  );

  // Synthetic failing fixture verifies child log tail diagnostics.
  const failWork = mkdtempSync(path.join(tmpdir(), 'limina-astro-bench-fail-'));
  t.after(() => rmSync(failWork, { force: true, recursive: true }));
  const failFixture = path.join(failWork, 'fixture');
  const failOutput = path.join(failWork, 'out');
  mkdirSync(failFixture, { recursive: true });
  writeFileSync(
    path.join(failFixture, 'package.json'),
    JSON.stringify({ name: 'synthetic-astro-failure', private: true }),
  );
  writeFileSync(
    path.join(failFixture, 'limina.config.mjs'),
    "throw new Error('SYNTHETIC_ASTRO_BENCH_FAILURE');\n",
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
  assert.ok(caught, 'expected bench/astro/run.ts to fail on synthetic fixture');
  assert.notEqual(caught.status, 0);
  const stderr = caught.stderr ?? '';
  assert.ok(
    stderr.includes('--- child.log tail ---') &&
      stderr.includes('SYNTHETIC_ASTRO_BENCH_FAILURE'),
    `expected failure output to include child.log tail and error marker; got:\n${stderr}`,
  );
});
