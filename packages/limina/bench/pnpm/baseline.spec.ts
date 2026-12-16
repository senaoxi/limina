import {
  assertCompliantBuildOutputs,
  cleanBuildOutputs,
  type OutputBaseline,
  PNPM_BUILD_TARGET,
  resolveBaselinePath,
  verifyBuildOutputs,
} from '@limina/ecosystem-ci/pnpm';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runLimina } from '../../integration/helpers/run-limina';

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
      'Set LIMINA_PNPM_FIXTURE to the senaoxi/pnpm checkout pinned in @limina/ecosystem-ci to run live output compliance verification.',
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
      });
      assert.ok(
        result.code === 0 && !result.cancelled,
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

test('pnpm benchmark failure diagnostics surface the child log tail', (t) => {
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
