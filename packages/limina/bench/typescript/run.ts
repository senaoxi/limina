import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  cliRepo,
  codeIdentity,
  physicalPath,
  writeJson,
} from '../cli-benchmark';
import {
  type GraphPrepareVerification,
  invokeBenchmarkLimina,
  isInside,
  observeCheckSnapshot,
  observeGraphPrepareArtifacts,
  readGitHead,
  readJsonVersion,
} from '../walltime-harness';

const TYPESCRIPT_BENCHMARK_REPO = 'senaoxi/TypeScript';
const TYPESCRIPT_BENCHMARK_REF = 'benchmark/limina';

const repo = path.resolve(import.meta.dirname, '../../../..');
const distribution = path.join(cliRepo, 'packages/limina/dist');
const cli = path.join(distribution, 'bin/limina.js');
const leafEditRelativePath = 'src/tsc/tsc.ts';
const leafEditMarker = '\n// limina-benchmark-leaf-edit\n';
const generatedDiagnosticsRelativePath =
  'src/compiler/diagnosticInformationMap.generated.ts';

const suites = {
  all: [
    'graph-prepare-cold',
    'graph-prepare-warm',
    'tsc-cold',
    'tsc-warm',
    'tsc-edit-leaf',
    'tsgo-cold',
    'tsgo-warm',
    'tsgo-edit-leaf',
  ],
  graph: ['graph-prepare-cold', 'graph-prepare-warm'],
  tsc: ['tsc-cold', 'tsc-warm', 'tsc-edit-leaf'],
  tsgo: ['tsgo-cold', 'tsgo-warm', 'tsgo-edit-leaf'],
} as const;

type SuiteName = keyof typeof suites;
type BenchmarkCase = (typeof suites.all)[number];
type CheckerMode = 'tsc' | 'tsgo';

const walltimeNames: Record<BenchmarkCase, string> = {
  'graph-prepare-cold': 'TypeScript graph prepare (cold)',
  'graph-prepare-warm': 'TypeScript graph prepare (warm)',
  'tsc-cold': 'TypeScript check (tsc, cold)',
  'tsc-edit-leaf': 'TypeScript check (tsc, incremental leaf edit)',
  'tsc-warm': 'TypeScript check (tsc, warm)',
  'tsgo-cold': 'TypeScript check (tsgo, cold)',
  'tsgo-edit-leaf': 'TypeScript check (tsgo, incremental leaf edit)',
  'tsgo-warm': 'TypeScript check (tsgo, warm)',
};

interface CaseResult {
  readonly caseId: BenchmarkCase;
  readonly command: readonly string[];
  readonly elapsedMs: number;
  readonly name: string;
  readonly verification: Record<string, unknown>;
}

interface RunnerState {
  graphPrepareSeed: GraphPrepareVerification | undefined;
  lastCheckCacheRevision: string | null;
  lastCheckStartedAt: string | undefined;
  warmMode: CheckerMode | undefined;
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

function parseCheckCase(
  caseId: Exclude<BenchmarkCase, `graph-prepare-${string}`>,
): {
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
  await invokeBenchmarkLimina({
    args: liminaCheckArguments(options.mode),
    caseId: options.seedName,
    cli,
    dryRun: false,
    fixtureRoot: options.fixtureRoot,
    folder: path.join(options.runDirectory, options.seedName),
    isWalltime: false,
    name: `seed: ${options.seedName}`,
    timeoutMs: 600_000,
  });
  const seeded = observeCheckSnapshot(options.fixtureRoot);
  options.state.lastCheckStartedAt = seeded.startedAt;
  options.state.lastCheckCacheRevision = seeded.cacheRevision;
  options.state.warmMode = options.mode;
  options.state.graphPrepareSeed = undefined;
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

  if (caseId === 'graph-prepare-cold') {
    if (!options.dryRun) {
      rmSync(liminaDirectory, { force: true, recursive: true });
    }
    const timing = await invokeBenchmarkLimina({
      args: ['graph', 'prepare'],
      caseId,
      cli,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
      timeoutMs: 600_000,
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : { ...observeGraphPrepareArtifacts(options.fixtureRoot) };
    if (!options.dryRun) {
      options.state.graphPrepareSeed =
        verification as unknown as GraphPrepareVerification;
      options.state.warmMode = undefined;
    }
    return { caseId, name, ...timing, verification };
  }

  if (caseId === 'graph-prepare-warm') {
    if (!options.dryRun && options.state.graphPrepareSeed === undefined) {
      rmSync(liminaDirectory, { force: true, recursive: true });
      await invokeBenchmarkLimina({
        args: ['graph', 'prepare'],
        caseId: 'seed-graph-prepare-warm',
        cli,
        dryRun: false,
        fixtureRoot: options.fixtureRoot,
        folder: path.join(options.runDirectory, 'seed-graph-prepare-warm'),
        isWalltime: false,
        name: 'seed: TypeScript graph prepare (warm)',
        timeoutMs: 600_000,
      });
      options.state.graphPrepareSeed = observeGraphPrepareArtifacts(
        options.fixtureRoot,
      );
    }
    const timing = await invokeBenchmarkLimina({
      args: ['graph', 'prepare'],
      caseId,
      cli,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
      timeoutMs: 600_000,
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : {
          ...observeGraphPrepareArtifacts(
            options.fixtureRoot,
            options.state.graphPrepareSeed,
          ),
        };
    return { caseId, name, ...timing, verification };
  }

  const { kind, mode } = parseCheckCase(caseId);
  const checkArguments = liminaCheckArguments(mode);

  if (kind === 'cold') {
    if (!options.dryRun) {
      rmSync(liminaDirectory, { force: true, recursive: true });
    }
    const timing = await invokeBenchmarkLimina({
      args: checkArguments,
      caseId,
      cli,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
      timeoutMs: 600_000,
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : { ...observeCheckSnapshot(options.fixtureRoot) };
    if (!options.dryRun && 'startedAt' in verification) {
      options.state.lastCheckStartedAt = verification.startedAt;
      options.state.lastCheckCacheRevision =
        (verification.cacheRevision as string | null) ?? null;
    }
    options.state.warmMode = mode;
    options.state.graphPrepareSeed = undefined;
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
    const timing = await invokeBenchmarkLimina({
      args: checkArguments,
      caseId,
      cli,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
      timeoutMs: 600_000,
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : (() => {
          const observed = observeCheckSnapshot(options.fixtureRoot, {
            previousStartedAt: options.state.lastCheckStartedAt,
          });
          return {
            ...observed,
            cacheReusedUnchanged:
              options.state.lastCheckCacheRevision !== null &&
              observed.cacheRevision === options.state.lastCheckCacheRevision,
          };
        })();
    if (!options.dryRun && 'startedAt' in verification) {
      options.state.lastCheckStartedAt = verification.startedAt;
      options.state.lastCheckCacheRevision =
        (verification.cacheRevision as string | null) ?? null;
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
    const timing = await invokeBenchmarkLimina({
      args: checkArguments,
      caseId,
      cli,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
      timeoutMs: 600_000,
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : {
          ...observeCheckSnapshot(options.fixtureRoot, {
            previousStartedAt: options.state.lastCheckStartedAt,
          }),
        };
    if (!options.dryRun && 'startedAt' in verification) {
      options.state.lastCheckStartedAt = verification.startedAt;
    }
    return { caseId, name, ...timing, verification };
  } finally {
    if (!options.dryRun) {
      writeFileSync(editPath, original, 'utf8');
      utimesSync(editPath, originalStat.atime, originalStat.mtime);
      // The persisted cache now reflects the edited leaf, so subsequent warm runs must re-seed.
      options.state.warmMode = undefined;
      options.state.graphPrepareSeed = undefined;
      options.state.lastCheckCacheRevision = null;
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
      'Usage: pnpm run bench:typescript [--suite graph|tsc|tsgo|all] [--cases c1,c2] [--fixture DIRECTORY] [--walltime] [--output DIRECTORY] [--dry-run]\n' +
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
  const identity = codeIdentity(cliRepo, 'dist');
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
    graphPrepareSeed: undefined,
    lastCheckCacheRevision: null,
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
    codeIdentity(cliRepo, 'dist'),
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
