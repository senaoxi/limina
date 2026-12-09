import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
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
import { runLimina } from '../../integration/helpers/run-limina';
import type { CheckIssueSnapshot } from '../../src/check-reporting/snapshot/types';
import { codeIdentity, physicalPath, writeJson } from '../cli-benchmark';

const TYPESCRIPT_BENCHMARK_REPO = 'senaoxi/TypeScript';
const TYPESCRIPT_BENCHMARK_REF = 'benchmark/limina';

const repo = path.resolve(import.meta.dirname, '../../../..');
const distribution = path.join(repo, 'packages/limina/dist');
const cli = path.join(distribution, 'bin/limina.js');
const leafEditRelativePath = 'src/tsc/tsc.ts';
const leafEditMarker = '\n// limina-benchmark-leaf-edit\n';
const generatedDiagnosticsRelativePath =
  'src/compiler/diagnosticInformationMap.generated.ts';

const suites = {
  all: [
    'tsc-cold',
    'tsc-warm',
    'tsc-edit-leaf',
    'tsgo-cold',
    'tsgo-warm',
    'tsgo-edit-leaf',
  ],
  tsc: ['tsc-cold', 'tsc-warm', 'tsc-edit-leaf'],
  tsgo: ['tsgo-cold', 'tsgo-warm', 'tsgo-edit-leaf'],
} as const;

type SuiteName = keyof typeof suites;
type BenchmarkCase = (typeof suites.all)[number];
type CheckerMode = 'tsc' | 'tsgo';

const walltimeNames: Record<BenchmarkCase, string> = {
  'tsc-cold': 'TypeScript check (tsc, cold)',
  'tsc-edit-leaf': 'TypeScript check (tsc, incremental leaf edit)',
  'tsc-warm': 'TypeScript check (tsc, warm)',
  'tsgo-cold': 'TypeScript check (tsgo, cold)',
  'tsgo-edit-leaf': 'TypeScript check (tsgo, incremental leaf edit)',
  'tsgo-warm': 'TypeScript check (tsgo, warm)',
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
  lastCheckStartedAt: string | undefined;
  warmMode: CheckerMode | undefined;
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

function ensureGeneratedDiagnostics(
  fixtureRoot: string,
  isDryRun: boolean,
): void {
  const generatedPath = path.join(
    fixtureRoot,
    generatedDiagnosticsRelativePath,
  );
  if (isDryRun || existsSync(generatedPath)) return;
  execFileSync(
    process.execPath,
    [
      'scripts/processDiagnosticMessages.mjs',
      'src/compiler/diagnosticMessages.json',
    ],
    {
      cwd: fixtureRoot,
      stdio: 'inherit',
    },
  );
  assert.ok(
    existsSync(generatedPath),
    `Expected generated diagnostics file at ${generatedPath}`,
  );
}

function liminaCheckArguments(mode: CheckerMode): readonly string[] {
  return mode === 'tsgo' ? ['check', '--mode', 'tsgo'] : ['check'];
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
  try {
    const child = await runLimina({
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
      timeout: 600_000,
    });
    const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
    assert.ok(
      child.code === 0 && !child.timedOut,
      `${options.name} failed (${String(child.signal ?? child.code)}); see ${logPath}`,
    );
    return { command, elapsedMs };
  } finally {
    closeSync(logFd);
  }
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

function parseCase(caseId: BenchmarkCase): {
  readonly kind: 'cold' | 'edit-leaf' | 'warm';
  readonly mode: CheckerMode;
} {
  if (caseId.startsWith('tsgo-')) {
    return {
      kind: caseId.slice('tsgo-'.length) as 'cold' | 'edit-leaf' | 'warm',
      mode: 'tsgo',
    };
  }
  return {
    kind: caseId.slice('tsc-'.length) as 'cold' | 'edit-leaf' | 'warm',
    mode: 'tsc',
  };
}

async function seedWarmCache(options: {
  readonly fixtureRoot: string;
  readonly mode: CheckerMode;
  readonly runDirectory: string;
  readonly seedName: string;
  readonly state: RunnerState;
}): Promise<void> {
  const liminaDirectory = path.join(options.fixtureRoot, '.limina');
  rmSync(liminaDirectory, { force: true, recursive: true });
  await invokeLimina({
    args: liminaCheckArguments(options.mode),
    caseId: options.seedName,
    dryRun: false,
    fixtureRoot: options.fixtureRoot,
    folder: path.join(options.runDirectory, options.seedName),
    isWalltime: false,
    name: `seed: ${options.seedName}`,
  });
  const seeded = observeCheckSnapshot(options.fixtureRoot, undefined);
  options.state.lastCheckStartedAt = seeded.startedAt;
  options.state.warmMode = options.mode;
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
  const { kind, mode } = parseCase(caseId);
  const name = walltimeNames[caseId];
  const folder = path.join(options.runDirectory, caseId);
  const liminaDirectory = path.join(options.fixtureRoot, '.limina');
  const checkArguments = liminaCheckArguments(mode);

  if (kind === 'cold') {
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
    options.state.warmMode = mode;
    return { caseId, name, ...timing, verification };
  }

  if (!options.dryRun && options.state.warmMode !== mode) {
    await seedWarmCache({
      fixtureRoot: options.fixtureRoot,
      mode,
      runDirectory: options.runDirectory,
      seedName: `seed-${caseId}`,
      state: options.state,
    });
  }

  if (kind === 'warm') {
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
      'Usage: pnpm run bench:typescript [--suite tsc|tsgo|all] [--cases c1,c2] [--fixture DIRECTORY] [--walltime] [--output DIRECTORY] [--dry-run]\n' +
        `Fixture: ${TYPESCRIPT_BENCHMARK_REPO}@${TYPESCRIPT_BENCHMARK_REF}\n`,
    );
    return;
  }

  const fixtureInput =
    values.fixture ??
    process.env.LIMINA_TYPESCRIPT_FIXTURE ??
    path.resolve(repo, '../TypeScript');
  const fixtureRoot = realpathSync(path.resolve(fixtureInput));
  assert.ok(
    existsSync(path.join(fixtureRoot, 'limina.config.mjs')),
    `Expected Limina-configured TypeScript checkout at ${fixtureRoot}`,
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
    'output directory must be outside both limina and TypeScript checkouts',
  );

  ensureGeneratedDiagnostics(fixtureRoot, values['dry-run']);
  const identity = codeIdentity(repo, 'dist');
  mkdirSync(outputRoot, { recursive: true });
  const runDirectory = mkdtempSync(path.join(outputRoot, 'typescript-bench-'));
  process.stdout.write(`${runDirectory}\n`);

  const environment = {
    codeHash: identity,
    fixtureCommit: readGitHead(fixtureRoot),
    fixtureRef: `${TYPESCRIPT_BENCHMARK_REPO}@${TYPESCRIPT_BENCHMARK_REF}`,
    fixtureRoot,
    instrument: isWalltime ? 'codspeed-walltime' : 'local-walltime',
    liminaVersion: readJsonVersion(path.join(distribution, 'package.json')),
    node: process.versions.node,
    platform: `${os.type()}-${os.release()}-${os.arch()}`,
    tscVersion: readJsonVersion(
      path.join(fixtureRoot, 'node_modules/typescript/package.json'),
    ),
    tsgoVersion: readJsonVersion(
      path.join(
        fixtureRoot,
        'node_modules/@typescript/native-preview/package.json',
      ),
    ),
  };
  writeJson(path.join(runDirectory, 'environment.json'), environment);

  const state: RunnerState = {
    lastCheckStartedAt: undefined,
    warmMode: undefined,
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
