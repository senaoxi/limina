import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('xyflow runs its cases, restores edits and captures failure diagnostics', (t) => {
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
  regions: {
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
