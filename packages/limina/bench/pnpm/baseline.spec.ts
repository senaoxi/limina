import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { runLimina } from '../../integration/helpers/run-limina';
import {
  assertCompliantBuildOutputs,
  cleanBuildOutputs,
  type OutputBaseline,
  PNPM_BENCHMARK_REF,
  PNPM_BENCHMARK_REPO,
  PNPM_BUILD_TARGET,
  resolveBaselinePath,
  verifyBuildOutputs,
} from './baseline';

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function createSyntheticFixture(root: string): {
  readonly baseline: OutputBaseline;
  readonly baselinePath: string;
} {
  const packageALibrary = path.join(root, 'packages/a/lib');
  const packageBLibrary = path.join(root, 'packages/b/lib');
  const standaloneLibrary = path.join(root, 'tools/standalone/lib');
  mkdirSync(packageALibrary, { recursive: true });
  mkdirSync(packageBLibrary, { recursive: true });
  mkdirSync(standaloneLibrary, { recursive: true });

  const aJs = 'export const a = 1;\n';
  const aDts = 'export declare const a: number;\n';
  const bOriginDts = 'export declare function f(x: { v?: string }): boolean;\n';
  const bExpectedDts =
    'export declare function f(x: Partial<{ v?: string }>): boolean;\n';
  const standaloneJs = 'export const standalone = true;\n';

  writeFileSync(path.join(packageALibrary, 'index.js'), aJs);
  writeFileSync(path.join(packageALibrary, 'index.d.ts'), aDts);
  writeFileSync(path.join(packageBLibrary, 'index.d.ts'), bExpectedDts);
  writeFileSync(path.join(standaloneLibrary, 'index.js'), standaloneJs);

  const baseline: OutputBaseline = {
    allowedSourceDivergences: {
      'packages/b/lib/index.d.ts': {
        expectedBytes: Buffer.byteLength(bExpectedDts),
        expectedSha256: sha256(bExpectedDts),
        originBytes: Buffer.byteLength(bOriginDts),
        originSha256: sha256(bOriginDts),
        reason: 'Intentional source type adjustment.',
        sourceFile: 'packages/b/src/index.ts',
      },
    },
    description: 'Synthetic test baseline',
    packages: {
      'packages/a': {
        fileCount: 2,
        files: {
          'index.d.ts': {
            bytes: Buffer.byteLength(aDts),
            sha256: sha256(aDts),
          },
          'index.js': { bytes: Buffer.byteLength(aJs), sha256: sha256(aJs) },
        },
        libDir: 'packages/a/lib',
        scope: 'pnpm',
      },
      'packages/b': {
        fileCount: 1,
        files: {
          'index.d.ts': {
            bytes: Buffer.byteLength(bOriginDts),
            sha256: sha256(bOriginDts),
          },
        },
        libDir: 'packages/b/lib',
        scope: 'pnpm',
      },
      'tools/standalone': {
        fileCount: 1,
        files: {
          'index.js': {
            bytes: Buffer.byteLength(standaloneJs),
            sha256: sha256(standaloneJs),
          },
        },
        libDir: 'tools/standalone/lib',
        scope: 'standalone',
      },
    },
    schemaVersion: 1,
    source: {
      buildTarget: PNPM_BUILD_TARGET,
      originCommit: '0000000000000000000000000000000000000000',
      originRef: 'v0.0.0-test',
      tsgoVersion: '7.0.0-dev.test',
    },
    summary: {
      pnpmScopeBytes:
        Buffer.byteLength(aJs) +
        Buffer.byteLength(aDts) +
        Buffer.byteLength(bOriginDts),
      pnpmScopeFiles: 3,
      pnpmScopePackages: 2,
      standalonePackages: 1,
      totalBytes:
        Buffer.byteLength(aJs) +
        Buffer.byteLength(aDts) +
        Buffer.byteLength(bOriginDts) +
        Buffer.byteLength(standaloneJs),
      totalFiles: 4,
      totalPackages: 3,
    },
  };

  const baselinePath = resolveBaselinePath(root);
  mkdirSync(path.dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  return { baseline, baselinePath };
}

test('passes when emitted files match baseline and pinned source divergences', (t) => {
  const work = mkdtempSync(path.join(tmpdir(), 'limina-pnpm-baseline-pass-'));
  t.after(() => rmSync(work, { force: true, recursive: true }));
  createSyntheticFixture(work);

  const report = verifyBuildOutputs({ fixtureRoot: work, scope: 'pnpm' });
  assertCompliantBuildOutputs(report);
  assert.deepEqual(report.counts, {
    checkedPackages: 2,
    exactOriginMatches: 2,
    expectedFiles: 3,
    extraFiles: 0,
    matchedDivergences: 1,
    mismatchedFiles: 0,
    missingDirs: 0,
    missingFiles: 0,
  });
});

test('fails on content mismatch, missing file, extra file, or drifted divergence', (t) => {
  const work = mkdtempSync(path.join(tmpdir(), 'limina-pnpm-baseline-fail-'));
  t.after(() => rmSync(work, { force: true, recursive: true }));
  createSyntheticFixture(work);

  // Content mismatch
  writeFileSync(
    path.join(work, 'packages/a/lib/index.js'),
    'export const a = 2;\n',
  );
  // Drifted divergence
  writeFileSync(
    path.join(work, 'packages/b/lib/index.d.ts'),
    'export declare function f(x: unknown): boolean;\n',
  );
  // Missing expected file
  rmSync(path.join(work, 'packages/a/lib/index.d.ts'));
  // Unexpected extra file
  writeFileSync(path.join(work, 'packages/a/lib/extra.js'), 'export {};\n');

  const report = verifyBuildOutputs({ fixtureRoot: work, scope: 'pnpm' });
  assert.equal(report.ok, false);
  assert.equal(report.counts.missingFiles, 1);
  assert.equal(report.counts.extraFiles, 1);
  assert.equal(report.counts.mismatchedFiles, 2);
  assert.throws(
    () => assertCompliantBuildOutputs(report),
    /compliance failed/u,
  );
});

test('cleanBuildOutputs removes scoped lib directories and build tsbuildinfo only', (t) => {
  const work = mkdtempSync(path.join(tmpdir(), 'limina-pnpm-baseline-clean-'));
  t.after(() => rmSync(work, { force: true, recursive: true }));
  createSyntheticFixture(work);

  const buildInfo = path.join(work, '.limina/tsbuildinfo/build/a.tsbuildinfo');
  mkdirSync(path.dirname(buildInfo), { recursive: true });
  writeFileSync(buildInfo, '{}');

  const { removedDirs } = cleanBuildOutputs({
    cleanBuildInfo: true,
    fixtureRoot: work,
    scope: 'pnpm',
  });
  assert.equal(removedDirs, 2);
  assert.equal(existsSync(path.join(work, 'packages/a/lib')), false);
  assert.equal(existsSync(path.join(work, 'packages/b/lib')), false);
  assert.equal(existsSync(path.join(work, 'tools/standalone/lib')), true);
  assert.equal(existsSync(buildInfo), false);
});

const liveFixture = process.env.LIMINA_PNPM_FIXTURE;

test(
  'limina-managed pnpm build outputs comply with pnpm-origin fixed baseline',
  {
    skip:
      !liveFixture &&
      'Set LIMINA_PNPM_FIXTURE to a senaoxi/pnpm@benchmark/limina checkout to run live output compliance verification.',
  },
  async () => {
    assert.ok(liveFixture);
    const fixtureRoot = path.resolve(liveFixture);
    if (process.env.LIMINA_PNPM_SKIP_BUILD !== '1') {
      cleanBuildOutputs({
        cleanBuildInfo: true,
        fixtureRoot,
        scope: 'pnpm',
      });
      const result = await runLimina({
        args: ['build', PNPM_BUILD_TARGET],
        cwd: fixtureRoot,
        fixtureName: 'pnpm-output-compliance',
        timeout: 900_000,
      });
      assert.ok(
        result.code === 0 && !result.timedOut,
        `limina build ${PNPM_BUILD_TARGET} failed (code=${String(result.code)}, signal=${String(result.signal)}):\n${result.stderr}`,
      );
    }

    const report = verifyBuildOutputs({ fixtureRoot, scope: 'pnpm' });
    assertCompliantBuildOutputs(report);
    assert.ok(
      report.counts.checkedPackages >= 180 &&
        report.counts.expectedFiles >= 2200,
      `unexpected baseline coverage: ${JSON.stringify(report.counts)}`,
    );
  },
);

test('codspeed pnpm fixture job consolidates check, graph prepare, and build in one prepared checkout', (t) => {
  assert.equal(PNPM_BENCHMARK_REPO, 'senaoxi/pnpm');
  assert.equal(PNPM_BENCHMARK_REF, 'benchmark/limina');

  const workflow = parseYaml(
    readFileSync(
      new URL('../../../../.github/workflows/codspeed.yml', import.meta.url),
      'utf8',
    ),
  ) as {
    jobs: Record<
      string,
      {
        steps?: {
          name?: string;
          run?: string;
          uses?: string;
          env?: Record<string, string>;
          with?: Record<string, string>;
        }[];
      }
    >;
  };

  assert.equal(
    workflow.jobs['pnpm-check-walltime'],
    undefined,
    'pnpm-check-walltime should be consolidated into pnpm-walltime to avoid duplicate fixture installation',
  );
  assert.equal(
    workflow.jobs['pnpm-build-walltime'],
    undefined,
    'pnpm-build-walltime should be consolidated into pnpm-walltime to avoid duplicate fixture installation',
  );

  const jobNames = ['pnpm-walltime'] as const;
  for (const jobName of jobNames) {
    const checkoutStep = workflow.jobs[jobName]?.steps?.find(
      (entry) => entry.name === 'Checkout pnpm benchmark fixture',
    );
    assert.equal(
      checkoutStep?.with?.repository,
      PNPM_BENCHMARK_REPO,
      `${jobName} must checkout ${PNPM_BENCHMARK_REPO}`,
    );
    assert.equal(
      checkoutStep?.with?.ref,
      PNPM_BENCHMARK_REF,
      `${jobName} must checkout ${PNPM_BENCHMARK_REF}`,
    );

    const steps = workflow.jobs[jobName]!.steps!;
    const paired = steps.findIndex(
      (entry) =>
        entry.uses === './.github/actions/paired-walltime' &&
        entry.with?.suite === 'pnpm',
    );
    const compliance = steps.findIndex(
      (entry) => entry.name === 'Run pnpm output compliance integration test',
    );
    assert.ok(
      paired !== -1 && compliance > paired,
      'check the final HEAD build after pairing',
    );
    assert.equal(
      steps[compliance]!.env?.LIMINA_PNPM_FIXTURE,
      '${{ runner.temp }}/pnpm-walltime/work/fixture',
    );

    const step = workflow.jobs[jobName]?.steps?.find(
      (entry) =>
        entry.name === 'Prepare pnpm benchmark fixture outside checkout',
    );
    assert.ok(step?.run, `${jobName} must define the fixture preparation step`);
    assert.equal(
      step.run.includes('--pm-on-fail=ignore'),
      false,
      `${jobName} must not force Limina's pnpm 12 onto the fixture lockfile`,
    );
  }

  if (process.platform === 'win32') return;

  const stepScripts = jobNames.map((jobName) => {
    const step = workflow.jobs[jobName]?.steps?.find(
      (entry) =>
        entry.name === 'Prepare pnpm benchmark fixture outside checkout',
    );
    assert.ok(step?.run);
    return { jobName, run: step.run };
  });

  const bashExecutable = ['/bin/bash', '/usr/bin/bash'].find((candidate) =>
    existsSync(candidate),
  );
  assert.ok(bashExecutable, 'expected bash executable on POSIX host');

  const mvExecutable = ['/bin/mv', '/usr/bin/mv'].find((candidate) =>
    existsSync(candidate),
  );
  assert.ok(mvExecutable, 'expected mv executable on POSIX host');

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
    readonly script: string;
    readonly storePath?: string;
  }): {
    readonly calls: RecordedInvocation[];
    readonly fixtureRealpath: string;
  } => {
    const work = mkdtempSync(path.join(tmpdir(), 'limina-codspeed-step-'));
    t.after(() => rmSync(work, { force: true, recursive: true }));

    const workspace = path.join(work, 'workspace');
    const fixtureCheckout = path.join(workspace, '.pnpm-benchmark-fixture');
    const runnerTemporary = path.join(work, 'runner-temp');
    const bin = path.join(work, 'bin');
    const capture = path.join(work, 'calls.jsonl');

    mkdirSync(fixtureCheckout, { recursive: true });
    mkdirSync(runnerTemporary, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(capture, '');
    writeFileSync(
      path.join(fixtureCheckout, 'package.json'),
      JSON.stringify(
        options.packageManager === undefined
          ? { name: 'pnpm-fixture' }
          : { name: 'pnpm-fixture', packageManager: options.packageManager },
      ),
    );

    symlinkSync(process.execPath, path.join(bin, 'node'));
    symlinkSync(mvExecutable, path.join(bin, 'mv'));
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

    execFileSync(bashExecutable, ['-c', options.script], {
      cwd: workspace,
      encoding: 'utf8',
      env: environment,
      stdio: 'pipe',
    });

    const fixturePath = path.join(runnerTemporary, 'pnpm-fixture');
    assert.equal(existsSync(fixtureCheckout), false);
    assert.equal(existsSync(fixturePath), true);
    const fixtureRealpath = realpathSync.native(fixturePath);
    const calls = readFileSync(capture, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RecordedInvocation);
    return { calls, fixtureRealpath };
  };

  for (const { jobName, run } of stepScripts) {
    const storePath = '/tmp/limina-codspeed-store/v11';
    const corepackRun = runScenario({
      includeCorepack: true,
      packageManager: 'pnpm@11.1.1+sha512.fixture',
      script: run,
      storePath,
    });
    assert.deepEqual(
      corepackRun.calls.map(({ args, tool }) => ({ args, tool })),
      [
        { args: ['prepare', 'pnpm@11.1.1+sha512.fixture'], tool: 'corepack' },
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
      ],
      `${jobName} corepack sequence`,
    );
    assert.equal(
      corepackRun.calls[1]?.cwd,
      corepackRun.fixtureRealpath,
      `${jobName} corepack version must run in fixture directory`,
    );
    assert.equal(
      corepackRun.calls[2]?.cwd,
      corepackRun.fixtureRealpath,
      `${jobName} corepack install must run in fixture directory`,
    );

    const npmExecRun = runScenario({
      includeCorepack: false,
      packageManager: 'pnpm@11.1.1+sha512.fixture',
      script: run,
    });
    assert.deepEqual(
      npmExecRun.calls,
      [
        {
          args: [
            'exec',
            '--yes',
            '--package=pnpm@11.1.1',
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
            '--package=pnpm@11.1.1',
            '--',
            'pnpm',
            'install',
            '--frozen-lockfile',
            '--ignore-scripts',
          ],
          cwd: npmExecRun.fixtureRealpath,
          tool: 'npm',
        },
      ],
      `${jobName} npm exec fallback sequence`,
    );

    for (const invalidPackageManager of [undefined, 'yarn@4.0.0']) {
      assert.throws(
        () =>
          runScenario({
            includeCorepack: true,
            packageManager: invalidPackageManager,
            script: run,
          }),
        /Expected pnpm packageManager/u,
        `${jobName} must reject invalid fixture packageManager`,
      );
    }
  }
});

test('pnpm benchmark failure diagnostics surface child log tail and workflow uploads check artifacts', (t) => {
  const workflow = parseYaml(
    readFileSync(
      new URL('../../../../.github/workflows/codspeed.yml', import.meta.url),
      'utf8',
    ),
  ) as {
    jobs: Record<
      string,
      { steps?: { uses?: string; with?: { path?: string } }[] }
    >;
  };
  const uploadStep = workflow.jobs['pnpm-walltime']?.steps?.find((step) =>
    step.uses?.startsWith('actions/upload-artifact@'),
  );
  assert.ok(
    uploadStep?.with?.path,
    'pnpm-walltime must upload benchmark artifacts',
  );
  assert.ok(
    uploadStep.with.path.includes('last-run.json') &&
      uploadStep.with.path.includes('checker-build-diagnostic.log') &&
      uploadStep.with.path.includes('verify-build-outputs.json'),
    'pnpm-walltime must upload last-run.json, checker-build-diagnostic.log, and verify-build-outputs.json',
  );

  const work = mkdtempSync(path.join(tmpdir(), 'limina-pnpm-bench-fail-'));
  t.after(() => rmSync(work, { force: true, recursive: true }));
  const fixtureRoot = path.join(work, 'fixture');
  const outputRoot = path.join(work, 'out');
  mkdirSync(fixtureRoot, { recursive: true });
  createSyntheticFixture(fixtureRoot);
  writeFileSync(
    path.join(fixtureRoot, 'package.json'),
    JSON.stringify({ name: 'synthetic-pnpm-failure', private: true }),
  );
  writeFileSync(
    path.join(fixtureRoot, 'limina.config.mts'),
    "throw new Error('SYNTHETIC_PNPM_BENCH_FAILURE');\n",
  );

  const runScript = path.resolve(import.meta.dirname, 'run.ts');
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
        fixtureRoot,
        '--output',
        outputRoot,
      ],
      {
        cwd: path.resolve(import.meta.dirname, '../../../..'),
        encoding: 'utf8',
        stdio: 'pipe',
      },
    );
  } catch (error) {
    caught = error as { stderr?: string; status?: number };
  }
  assert.ok(caught, 'expected bench/pnpm/run.ts to fail on synthetic fixture');
  assert.notEqual(caught.status, 0);
  const stderr = caught.stderr ?? '';
  assert.ok(
    stderr.includes('--- child.log tail ---') &&
      stderr.includes('SYNTHETIC_PNPM_BENCH_FAILURE'),
    `expected failure output to include child.log tail and error marker; got:\n${stderr}`,
  );
});
