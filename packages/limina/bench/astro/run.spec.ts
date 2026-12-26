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

test('astro runs its cases, restores edits and captures failure diagnostics', (t) => {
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
