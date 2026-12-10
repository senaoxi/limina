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
import {
  codeIdentity,
  createBenchmarkChildEnvironment,
  createBenchmarkCliEntry,
  physicalPath,
  writeJson,
} from '../cli-benchmark';

const ASTRO_BENCHMARK_REPO = 'senaoxi/astro';
const ASTRO_BENCHMARK_REF = 'benchmark/limina';
const ASTRO_PIPELINE = 'astro-pilot';

const repo = path.resolve(import.meta.dirname, '../../../..');
const distribution = path.join(repo, 'packages/limina/dist');
const cli = path.join(distribution, 'bin/limina.js');
const leafEditRelativePath = 'examples/blog/src/consts.ts';
const leafEditMarker = '\n// limina-benchmark-leaf-edit\n';
const checkArguments = ['check', ASTRO_PIPELINE] as const;
const astroChildNodeOptions = '--max-old-space-size=8192';

function resolvePathKey(environment: NodeJS.ProcessEnv): string {
  return (
    Object.keys(environment).find((key) => key.toLowerCase() === 'path') ??
    'PATH'
  );
}

function canonicalDirectory(directory: string): string {
  const resolved = path.resolve(directory);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function createSanitizedAstroPath(rawPath: string | undefined): string {
  const nodeBinDirectory = canonicalDirectory(path.dirname(process.execPath));
  const parentPackageManagerEntry =
    process.env.npm_execpath ??
    Object.entries(process.env).find(
      ([key]) => key.toLowerCase() === 'npm_execpath',
    )?.[1];
  const parentPackageManagerBin = parentPackageManagerEntry
    ? canonicalDirectory(path.dirname(parentPackageManagerEntry))
    : undefined;
  const repoRoot = canonicalDirectory(repo);

  const filteredEntries = (rawPath ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .filter((entry) => {
      const canonical = canonicalDirectory(entry);
      if (isInside(repoRoot, canonical)) return false;
      if (
        parentPackageManagerBin !== undefined &&
        parentPackageManagerBin !== nodeBinDirectory &&
        canonical === parentPackageManagerBin
      ) {
        return false;
      }
      return true;
    });

  return filteredEntries.join(path.delimiter);
}

function createAstroChildEnvironment(): NodeJS.ProcessEnv {
  const base = createBenchmarkChildEnvironment();
  const pathKey = resolvePathKey(base);
  const sanitized = Object.fromEntries(
    Object.entries(base).filter(([key]) => {
      const name = key.toLowerCase();
      return (
        name !== 'init_cwd' &&
        name !== 'pnpm_package_name' &&
        !name.startsWith('npm_') &&
        !name.startsWith('pnpm_config_')
      );
    }),
  );
  sanitized[pathKey] = createSanitizedAstroPath(base[pathKey]);
  sanitized.NODE_OPTIONS = astroChildNodeOptions;
  return sanitized;
}

const suites = {
  all: ['check-cold', 'check-warm', 'check-edit-leaf'],
  check: ['check-cold', 'check-warm', 'check-edit-leaf'],
} as const;

type SuiteName = keyof typeof suites;
type BenchmarkCase = (typeof suites.all)[number];

const walltimeNames: Record<BenchmarkCase, string> = {
  'check-cold': 'astro check (cold)',
  'check-edit-leaf': 'astro check (incremental leaf edit)',
  'check-warm': 'astro check (warm)',
};

interface CaseResult {
  readonly caseId: BenchmarkCase;
  readonly command: readonly string[];
  readonly elapsedMs: number;
  readonly name: string;
  readonly verification: Record<string, unknown>;
}

interface RunnerState {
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
      stdio: ['ignore', 'pipe', 'ignore'],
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
    env: createAstroChildEnvironment(),
    fixtureName: `${options.caseId}-checker-build-diagnostic`,
    inheritParentEnv: false,
    timeout: 300_000,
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
      const errorIssues = snapshot.issues.filter(
        (issue) => issue.severity === 'error',
      );
      const displayedIssues =
        errorIssues.length > 0 ? errorIssues : snapshot.issues;
      sections.push(
        `--- last-run.json issues (${displayedIssues.length}/${snapshot.issues.length}) ---\n${JSON.stringify(displayedIssues.slice(0, 10), null, 2)}`,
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
  const childEnvironment = createAstroChildEnvironment();
  const entry = createBenchmarkCliEntry(
    cli,
    options.name,
    options.isWalltime,
    childEnvironment[resolvePathKey(childEnvironment)],
  );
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
      env: childEnvironment,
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
  readonly errorIssues: number;
  readonly result: string;
  readonly startedAt: string;
  readonly status: string;
  readonly warningIssues: number;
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
  const errorIssues = snapshot.issues.filter(
    (issue) => issue.severity === 'error',
  );
  assert.equal(errorIssues.length, 0, 'expected zero error check issues');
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
    errorIssues: errorIssues.length,
    result: snapshot.run.result,
    startedAt,
    status: snapshot.status,
    warningIssues: snapshot.issues.length - errorIssues.length,
  };
}

async function seedWarmCache(options: {
  readonly fixtureRoot: string;
  readonly runDirectory: string;
  readonly seedCaseId: string;
  readonly seedName: string;
  readonly state: RunnerState;
}): Promise<void> {
  const liminaDirectory = path.join(options.fixtureRoot, '.limina');
  rmSync(liminaDirectory, { force: true, recursive: true });
  await invokeLimina({
    args: checkArguments,
    caseId: options.seedCaseId,
    dryRun: false,
    fixtureRoot: options.fixtureRoot,
    folder: path.join(options.runDirectory, options.seedCaseId),
    isWalltime: false,
    name: options.seedName,
  });
  const seeded = observeCheckSnapshot(options.fixtureRoot, undefined);
  options.state.lastCheckStartedAt = seeded.startedAt;
  options.state.checkWarm = true;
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
      args: checkArguments,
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
      await seedWarmCache({
        fixtureRoot: options.fixtureRoot,
        runDirectory: options.runDirectory,
        seedCaseId: 'seed-check-warm',
        seedName: 'seed: astro check (warm)',
        state: options.state,
      });
    }
    const timing = await invokeLimina({
      args: checkArguments,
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

  if (!options.dryRun && !options.state.checkWarm) {
    await seedWarmCache({
      fixtureRoot: options.fixtureRoot,
      runDirectory: options.runDirectory,
      seedCaseId: 'seed-check-edit-leaf',
      seedName: 'seed: astro check (incremental leaf edit)',
      state: options.state,
    });
  }
  const editPath = path.join(options.fixtureRoot, leafEditRelativePath);
  const original = readFileSync(editPath, 'utf8');
  const originalStat = statSync(editPath);
  try {
    if (!options.dryRun) {
      writeFileSync(editPath, `${original}${leafEditMarker}`, 'utf8');
    }
    const timing = await invokeLimina({
      args: checkArguments,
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
      'Usage: pnpm run bench:astro -- [--suite check|all] [--cases c1,c2] [--fixture DIRECTORY] [--walltime] [--output DIRECTORY] [--dry-run]\n' +
        `Fixture: ${ASTRO_BENCHMARK_REPO}@${ASTRO_BENCHMARK_REF}\n`,
    );
    return;
  }

  const fixtureInput =
    values.fixture ??
    process.env.LIMINA_ASTRO_FIXTURE ??
    path.resolve(repo, '../astro');
  const fixtureRoot = realpathSync(path.resolve(fixtureInput));
  assert.ok(
    existsSync(path.join(fixtureRoot, 'limina.config.mjs')),
    `Expected Limina-configured astro checkout at ${fixtureRoot}`,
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
    'output directory must be outside both limina and astro checkouts',
  );

  const identity = codeIdentity(repo, 'dist');
  mkdirSync(outputRoot, { recursive: true });
  const runDirectory = mkdtempSync(path.join(outputRoot, 'astro-bench-'));
  process.stdout.write(`${runDirectory}\n`);

  const environment = {
    astroCheckVersion: readJsonVersion(
      path.join(
        fixtureRoot,
        'packages/language-tools/astro-check/package.json',
      ),
    ),
    astroVersion: readJsonVersion(
      path.join(fixtureRoot, 'packages/astro/package.json'),
    ),
    codeHash: identity,
    constrainedMemoryBytes: process.constrainedMemory(),
    cpus: os.cpus().length,
    fixtureCommit: readGitHead(fixtureRoot),
    fixtureRef: `${ASTRO_BENCHMARK_REPO}@${ASTRO_BENCHMARK_REF}`,
    fixtureRoot,
    heapSizeLimitBytes: v8.getHeapStatistics().heap_size_limit,
    instrument: isWalltime ? 'codspeed-walltime' : 'local-walltime',
    liminaVersion: readJsonVersion(path.join(distribution, 'package.json')),
    node: process.versions.node,
    nodeOptions: astroChildNodeOptions,
    pipeline: ASTRO_PIPELINE,
    platform: `${os.type()}-${os.release()}-${os.arch()}`,
    totalMemoryBytes: os.totalmem(),
    tscVersion: readJsonVersion(
      path.join(fixtureRoot, 'node_modules/typescript/package.json'),
    ),
  };
  writeJson(path.join(runDirectory, 'environment.json'), environment);

  const state: RunnerState = {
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
