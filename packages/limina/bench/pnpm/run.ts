import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import v8 from 'node:v8';
import { runLimina } from '../../integration/helpers/run-limina';
import type { CheckIssueSnapshot } from '../../src/check-reporting/snapshot/types';
import { codeIdentity, physicalPath, writeJson } from '../cli-benchmark';
import {
  assertCompliantBuildOutputs,
  cleanBuildOutputs,
  PNPM_BENCHMARK_REF,
  PNPM_BENCHMARK_REPO,
  PNPM_BUILD_TARGET,
  resolveBaselinePath,
  verifyBuildOutputs,
} from './baseline';

const repo = path.resolve(import.meta.dirname, '../../../..');
const distribution = path.join(repo, 'packages/limina/dist');
const cli = path.join(distribution, 'bin/limina.js');
const leafEditRelativePath = 'pnpm/src/formatError.ts';
const leafEditMarker = '\n// limina-benchmark-leaf-edit\n';

const suites = {
  all: [
    'check-cold',
    'check-warm',
    'check-edit-leaf',
    'build-cold',
    'build-warm',
  ],
  build: ['build-cold', 'build-warm'],
  check: ['check-cold', 'check-warm', 'check-edit-leaf'],
} as const;

type SuiteName = keyof typeof suites;
type BenchmarkCase = (typeof suites.all)[number];

const walltimeNames: Record<BenchmarkCase, string> = {
  'build-cold': 'pnpm build (cold)',
  'build-warm': 'pnpm build (warm)',
  'check-cold': 'pnpm check (cold)',
  'check-edit-leaf': 'pnpm check (incremental leaf edit)',
  'check-warm': 'pnpm check (warm)',
};

const childEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith('LIMINA_PROFILE'),
  ),
);

interface CaseResult {
  readonly caseId: BenchmarkCase;
  readonly command: readonly string[];
  readonly elapsedMs: number;
  readonly name: string;
  readonly verification: Record<string, unknown>;
}

interface RunnerState {
  buildWarm: boolean;
  checkWarm: boolean;
  lastCheckStartedAt: string | undefined;
}

function readJsonVersion(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  const manifest = JSON.parse(readFileSync(filePath, 'utf8')) as {
    version?: string;
  };
  return manifest.version ?? null;
}

function readGitHead(directory: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: directory,
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(realpathSync(parent), child);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

function removeStaleTypecheckConfig(fixtureRoot: string): void {
  const stray = path.join(fixtureRoot, '__typecheck__/tsconfig.json');
  if (existsSync(stray)) {
    rmSync(stray, { force: true });
  }
}

function createEntry(
  name: string,
  isWalltime: boolean,
): { readonly args: readonly string[]; readonly executable: string } {
  return isWalltime
    ? {
        args: [
          'exec-harness',
          '--warmup-time',
          '0s',
          '--max-rounds',
          '1',
          '--name',
          name,
          '--',
          process.execPath,
          cli,
        ],
        executable: 'codspeed',
      }
    : { args: [cli], executable: process.execPath };
}

const FAILURE_LOG_TAIL_LINES = 80;
const FAILURE_LOG_TAIL_CHARS = 8192;

function formatLogTail(text: string): string {
  const normalized = text.trimEnd();
  if (normalized.length === 0) return '<empty>';
  const tailLines = normalized
    .split('\n')
    .slice(-FAILURE_LOG_TAIL_LINES)
    .join('\n');
  return tailLines.length > FAILURE_LOG_TAIL_CHARS
    ? `…\n${tailLines.slice(-FAILURE_LOG_TAIL_CHARS)}`
    : tailLines;
}

function captureFailedCheckSnapshot(
  fixtureRoot: string,
  folder: string,
): CheckIssueSnapshot | undefined {
  const source = path.join(fixtureRoot, '.limina/check/last-run.json');
  if (!existsSync(source)) return undefined;
  try {
    copyFileSync(source, path.join(folder, 'last-run.json'));
    return JSON.parse(readFileSync(source, 'utf8')) as CheckIssueSnapshot;
  } catch {
    return undefined;
  }
}

async function captureCheckerBuildDiagnostic(options: {
  readonly fixtureRoot: string;
  readonly folder: string;
  readonly caseId: string;
}): Promise<string> {
  const diagnosticPath = path.join(
    options.folder,
    'checker-build-diagnostic.log',
  );
  const diagnostic = await runLimina({
    args: ['checker', 'build'],
    cwd: options.fixtureRoot,
    entry: { args: [cli], executable: process.execPath },
    env: {
      ...childEnvironment,
      CI: process.env.CI ?? 'true',
      FORCE_COLOR: undefined,
      NO_COLOR: '1',
      NODE_OPTIONS: '',
    },
    fixtureName: `${options.caseId}-checker-build-diagnostic`,
    inheritParentEnv: false,
    timeout: 180_000,
  });
  const combined = [diagnostic.stdout, diagnostic.stderr]
    .filter((part) => part.length > 0)
    .join('\n');
  writeFileSync(diagnosticPath, combined, 'utf8');
  return [
    `Diagnostic \`limina checker build\` (${String(diagnostic.signal ?? diagnostic.code)}; see ${diagnosticPath}):`,
    formatLogTail(combined),
  ].join('\n');
}

async function formatInvokeFailureMessage(options: {
  readonly args: readonly string[];
  readonly caseId: string;
  readonly child: Awaited<ReturnType<typeof runLimina>>;
  readonly fixtureRoot: string;
  readonly folder: string;
  readonly logPath: string;
  readonly name: string;
}): Promise<string> {
  const logContent = existsSync(options.logPath)
    ? readFileSync(options.logPath, 'utf8')
    : [options.child.stdout, options.child.stderr].join('\n');
  const sections = [
    `${options.name} failed (${String(options.child.signal ?? options.child.code)}); see ${options.logPath}`,
    `--- child.log tail ---\n${formatLogTail(logContent)}`,
  ];
  if (options.args[0] === 'check') {
    const snapshot = captureFailedCheckSnapshot(
      options.fixtureRoot,
      options.folder,
    );
    if (snapshot !== undefined && snapshot.issues.length > 0) {
      sections.push(
        `--- last-run.json issues (${snapshot.issues.length}) ---\n${JSON.stringify(snapshot.issues.slice(0, 10), null, 2)}`,
      );
      if (
        snapshot.issues.some(
          (issue) => issue.code === 'LIMINA_CHECKER_BUILD_FAILED',
        )
      ) {
        try {
          sections.push(
            `--- checker build diagnostic ---\n${await captureCheckerBuildDiagnostic(options)}`,
          );
        } catch (error) {
          sections.push(
            `--- checker build diagnostic failed ---\n${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }
  return sections.join('\n\n');
}

async function invokeLimina(options: {
  readonly args: readonly string[];
  readonly caseId: string;
  readonly dryRun: boolean;
  readonly fixtureRoot: string;
  readonly folder: string;
  readonly isWalltime: boolean;
  readonly name: string;
}): Promise<{
  readonly command: readonly string[];
  readonly elapsedMs: number;
}> {
  const entry = createEntry(options.name, options.isWalltime);
  const command = [entry.executable, ...entry.args, ...options.args];
  if (options.dryRun) {
    process.stdout.write(`[dry-run] ${options.name}: ${command.join(' ')}\n`);
    return { command, elapsedMs: 0 };
  }

  mkdirSync(options.folder, { recursive: true });
  const logPath = path.join(options.folder, 'child.log');
  const logFd = openSync(logPath, 'w');
  const start = performance.now();
  let child: Awaited<ReturnType<typeof runLimina>>;
  try {
    child = await runLimina({
      args: options.args,
      cwd: options.fixtureRoot,
      entry,
      env: {
        ...childEnvironment,
        CI: process.env.CI ?? 'true',
        FORCE_COLOR: undefined,
        NO_COLOR: '1',
        NODE_OPTIONS: '',
      },
      fixtureName: options.caseId,
      inheritParentEnv: false,
      onOutput: (chunk) => {
        writeSync(logFd, chunk);
      },
      timeout: 1_200_000,
    });
  } finally {
    closeSync(logFd);
  }
  const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
  if (child.code !== 0 || child.timedOut) {
    assert.fail(
      await formatInvokeFailureMessage({
        args: options.args,
        caseId: options.caseId,
        child,
        fixtureRoot: options.fixtureRoot,
        folder: options.folder,
        logPath,
        name: options.name,
      }),
    );
  }
  return { command, elapsedMs };
}

function observeCheckSnapshot(
  fixtureRoot: string,
  previousStartedAt: string | undefined,
): {
  readonly openIssues: number;
  readonly result: string;
  readonly startedAt: string;
  readonly status: string;
} {
  const snapshotPath = path.join(fixtureRoot, '.limina/check/last-run.json');
  assert.ok(
    existsSync(snapshotPath),
    `Missing check snapshot: ${snapshotPath}`,
  );
  const snapshot = JSON.parse(
    readFileSync(snapshotPath, 'utf8'),
  ) as CheckIssueSnapshot;
  assert.equal(snapshot.status, 'completed', 'expected completed check status');
  assert.equal(
    snapshot.run?.result,
    'passed',
    'expected passed check run result',
  );
  assert.equal(snapshot.issues.length, 0, 'expected zero open check issues');
  const startedAt = snapshot.run.startedAt;
  assert.ok(startedAt, 'expected check run startedAt timestamp');
  if (previousStartedAt !== undefined) {
    assert.notEqual(
      startedAt,
      previousStartedAt,
      'check run retained previous snapshot instead of writing a new report',
    );
  }
  return {
    openIssues: snapshot.issues.length,
    result: snapshot.run.result,
    startedAt,
    status: snapshot.status,
  };
}

function observeBuildCompliance(
  fixtureRoot: string,
  folder: string,
): Record<string, unknown> {
  const report = verifyBuildOutputs({ fixtureRoot, scope: 'pnpm' });
  writeJson(path.join(folder, 'verify-build-outputs.json'), report);
  assertCompliantBuildOutputs(report);
  return { ...report.counts };
}

async function runCase(
  caseId: BenchmarkCase,
  options: {
    readonly dryRun: boolean;
    readonly fixtureRoot: string;
    readonly isWalltime: boolean;
    readonly runDirectory: string;
    readonly state: RunnerState;
  },
): Promise<CaseResult> {
  const name = walltimeNames[caseId];
  const folder = path.join(options.runDirectory, caseId);
  const liminaDirectory = path.join(options.fixtureRoot, '.limina');

  if (caseId === 'check-cold') {
    if (!options.dryRun) {
      rmSync(liminaDirectory, { force: true, recursive: true });
    }
    const timing = await invokeLimina({
      args: ['check'],
      caseId,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : observeCheckSnapshot(options.fixtureRoot, undefined);
    if (!options.dryRun && 'startedAt' in verification) {
      options.state.lastCheckStartedAt = verification.startedAt;
    }
    options.state.checkWarm = true;
    return { caseId, name, ...timing, verification };
  }

  if (caseId === 'check-warm') {
    if (!options.dryRun && !options.state.checkWarm) {
      rmSync(liminaDirectory, { force: true, recursive: true });
      await invokeLimina({
        args: ['check'],
        caseId: 'seed-check-warm',
        dryRun: false,
        fixtureRoot: options.fixtureRoot,
        folder: path.join(options.runDirectory, 'seed-check-warm'),
        isWalltime: false,
        name: 'seed: pnpm check (warm)',
      });
      const seeded = observeCheckSnapshot(options.fixtureRoot, undefined);
      options.state.lastCheckStartedAt = seeded.startedAt;
      options.state.checkWarm = true;
    }
    const timing = await invokeLimina({
      args: ['check'],
      caseId,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : observeCheckSnapshot(
          options.fixtureRoot,
          options.state.lastCheckStartedAt,
        );
    if (!options.dryRun && 'startedAt' in verification) {
      options.state.lastCheckStartedAt = verification.startedAt;
    }
    return { caseId, name, ...timing, verification };
  }

  if (caseId === 'check-edit-leaf') {
    if (!options.dryRun && !options.state.checkWarm) {
      rmSync(liminaDirectory, { force: true, recursive: true });
      await invokeLimina({
        args: ['check'],
        caseId: 'seed-check-edit-leaf',
        dryRun: false,
        fixtureRoot: options.fixtureRoot,
        folder: path.join(options.runDirectory, 'seed-check-edit-leaf'),
        isWalltime: false,
        name: 'seed: pnpm check (incremental leaf edit)',
      });
      const seeded = observeCheckSnapshot(options.fixtureRoot, undefined);
      options.state.lastCheckStartedAt = seeded.startedAt;
      options.state.checkWarm = true;
    }
    const editPath = path.join(options.fixtureRoot, leafEditRelativePath);
    const original = readFileSync(editPath, 'utf8');
    const originalStat = statSync(editPath);
    try {
      if (!options.dryRun) {
        writeFileSync(editPath, `${original}${leafEditMarker}`, 'utf8');
      }
      const timing = await invokeLimina({
        args: ['check'],
        caseId,
        dryRun: options.dryRun,
        fixtureRoot: options.fixtureRoot,
        folder,
        isWalltime: options.isWalltime,
        name,
      });
      const verification = options.dryRun
        ? { dryRun: true }
        : observeCheckSnapshot(
            options.fixtureRoot,
            options.state.lastCheckStartedAt,
          );
      if (!options.dryRun && 'startedAt' in verification) {
        options.state.lastCheckStartedAt = verification.startedAt;
      }
      return { caseId, name, ...timing, verification };
    } finally {
      if (!options.dryRun) {
        writeFileSync(editPath, original, 'utf8');
        utimesSync(editPath, originalStat.atime, originalStat.mtime);
      }
    }
  }

  if (caseId === 'build-cold') {
    if (!options.dryRun) {
      cleanBuildOutputs({
        cleanBuildInfo: true,
        fixtureRoot: options.fixtureRoot,
        scope: 'pnpm',
      });
      rmSync(liminaDirectory, { force: true, recursive: true });
    }
    const timing = await invokeLimina({
      args: ['build', PNPM_BUILD_TARGET],
      caseId,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : observeBuildCompliance(options.fixtureRoot, folder);
    options.state.buildWarm = true;
    options.state.checkWarm = false;
    return { caseId, name, ...timing, verification };
  }

  if (!options.dryRun && !options.state.buildWarm) {
    cleanBuildOutputs({
      cleanBuildInfo: true,
      fixtureRoot: options.fixtureRoot,
      scope: 'pnpm',
    });
    rmSync(liminaDirectory, { force: true, recursive: true });
    const seedFolder = path.join(options.runDirectory, 'seed-build-warm');
    await invokeLimina({
      args: ['build', PNPM_BUILD_TARGET],
      caseId: 'seed-build-warm',
      dryRun: false,
      fixtureRoot: options.fixtureRoot,
      folder: seedFolder,
      isWalltime: false,
      name: 'seed: pnpm build (warm)',
    });
    observeBuildCompliance(options.fixtureRoot, seedFolder);
    options.state.buildWarm = true;
  }

  const timing = await invokeLimina({
    args: ['build', PNPM_BUILD_TARGET],
    caseId,
    dryRun: options.dryRun,
    fixtureRoot: options.fixtureRoot,
    folder,
    isWalltime: options.isWalltime,
    name,
  });
  const verification = options.dryRun
    ? { dryRun: true }
    : observeBuildCompliance(options.fixtureRoot, folder);
  return { caseId, name, ...timing, verification };
}

async function main(): Promise<void> {
  const rawArguments = process.argv.slice(2);
  const { values } = parseArgs({
    args: rawArguments[0] === '--' ? rawArguments.slice(1) : rawArguments,
    options: {
      cases: { type: 'string' },
      'dry-run': { default: false, type: 'boolean' },
      fixture: { type: 'string' },
      help: { default: false, short: 'h', type: 'boolean' },
      output: { default: os.tmpdir(), type: 'string' },
      suite: { default: 'all', type: 'string' },
      walltime: { default: false, type: 'boolean' },
    },
  });

  if (values.help) {
    process.stdout.write(
      'Usage: pnpm run bench:pnpm -- [--suite check|build|all] [--cases c1,c2] [--fixture DIRECTORY] [--walltime] [--output DIRECTORY] [--dry-run]\n' +
        `Fixture: ${PNPM_BENCHMARK_REPO}@${PNPM_BENCHMARK_REF}\n`,
    );
    return;
  }

  const fixtureInput =
    values.fixture ??
    process.env.LIMINA_PNPM_FIXTURE ??
    path.resolve(repo, '../pnpm');
  const fixtureRoot = realpathSync(path.resolve(fixtureInput));
  assert.ok(
    existsSync(path.join(fixtureRoot, 'limina.config.mts')),
    `Expected Limina-configured pnpm checkout at ${fixtureRoot}`,
  );
  assert.ok(
    existsSync(resolveBaselinePath(fixtureRoot)),
    `Missing pnpm-origin output baseline at ${resolveBaselinePath(fixtureRoot)}`,
  );
  assert.ok(
    existsSync(cli),
    'Build Limina distribution with "pnpm run build" first.',
  );

  const isWalltime = values.walltime;
  if (isWalltime && !values['dry-run']) {
    assert.ok(
      process.env.CODSPEED_RUNNER_MODE === 'walltime' &&
        Boolean(process.env.CODSPEED_PROFILE_FOLDER),
      '--walltime requires running under the CodSpeed Walltime runner',
    );
  }

  let selectedCases: readonly BenchmarkCase[];
  if (values.cases) {
    const requested = values.cases
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    assert.ok(requested.length > 0, '--cases must not be empty');
    for (const entry of requested) {
      assert.ok(
        Object.hasOwn(walltimeNames, entry),
        `Unknown case "${entry}". Expected one of: ${suites.all.join(', ')}`,
      );
    }
    selectedCases = requested as BenchmarkCase[];
  } else {
    assert.ok(
      Object.hasOwn(suites, values.suite),
      `Invalid --suite "${values.suite}". Expected one of: ${Object.keys(suites).join(', ')}`,
    );
    selectedCases = suites[values.suite as SuiteName];
  }

  const outputRoot = physicalPath(path.resolve(values.output));
  assert.ok(
    !isInside(repo, outputRoot) && !isInside(fixtureRoot, outputRoot),
    'output directory must be outside both limina and pnpm checkouts',
  );

  removeStaleTypecheckConfig(fixtureRoot);
  const identity = codeIdentity(repo, 'dist');
  mkdirSync(outputRoot, { recursive: true });
  const runDirectory = mkdtempSync(path.join(outputRoot, 'pnpm-bench-'));
  process.stdout.write(`${runDirectory}\n`);

  const environment = {
    codeHash: identity,
    constrainedMemoryBytes: process.constrainedMemory(),
    cpus: os.cpus().length,
    fixtureCommit: readGitHead(fixtureRoot),
    fixtureRef: `${PNPM_BENCHMARK_REPO}@${PNPM_BENCHMARK_REF}`,
    fixtureRoot,
    heapSizeLimitBytes: v8.getHeapStatistics().heap_size_limit,
    instrument: isWalltime ? 'codspeed-walltime' : 'local-walltime',
    liminaVersion: readJsonVersion(path.join(distribution, 'package.json')),
    node: process.versions.node,
    platform: `${os.type()}-${os.release()}-${os.arch()}`,
    totalMemoryBytes: os.totalmem(),
    tsgoVersion: readJsonVersion(
      path.join(
        fixtureRoot,
        'node_modules/@typescript/native-preview/package.json',
      ),
    ),
  };
  writeJson(path.join(runDirectory, 'environment.json'), environment);

  const state: RunnerState = {
    buildWarm: false,
    checkWarm: false,
    lastCheckStartedAt: undefined,
  };
  const results: CaseResult[] = [];
  for (const caseId of selectedCases) {
    results.push(
      await runCase(caseId, {
        dryRun: values['dry-run'],
        fixtureRoot,
        isWalltime,
        runDirectory,
        state,
      }),
    );
  }

  assert.equal(
    codeIdentity(repo, 'dist'),
    identity,
    'built Limina CLI changed during measurement',
  );

  const summary = {
    cases: results,
    environment,
    recordedAt: new Date().toISOString(),
  };
  writeJson(path.join(runDirectory, 'summary.json'), summary);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

await main();
