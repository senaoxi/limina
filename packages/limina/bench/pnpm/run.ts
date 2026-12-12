import assert from 'node:assert/strict';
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
import v8 from 'node:v8';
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
const distribution = path.join(cliRepo, 'packages/limina/dist');
const cli = path.join(distribution, 'bin/limina.js');
const leafEditRelativePath = 'pnpm/src/formatError.ts';
const leafEditMarker = '\n// limina-benchmark-leaf-edit\n';

const suites = {
  all: [
    'graph-prepare-cold',
    'graph-prepare-warm',
    'check-cold',
    'check-warm',
    'check-edit-leaf',
    'build-cold',
    'build-warm',
  ],
  build: ['build-cold', 'build-warm'],
  check: [
    'graph-prepare-cold',
    'graph-prepare-warm',
    'check-cold',
    'check-warm',
    'check-edit-leaf',
  ],
  graph: ['graph-prepare-cold', 'graph-prepare-warm'],
} as const;

type SuiteName = keyof typeof suites;
type BenchmarkCase = (typeof suites.all)[number];

const walltimeNames: Record<BenchmarkCase, string> = {
  'build-cold': 'pnpm build (cold)',
  'build-warm': 'pnpm build (warm)',
  'check-cold': 'pnpm check (cold)',
  'check-edit-leaf': 'pnpm check (incremental leaf edit)',
  'check-warm': 'pnpm check (warm)',
  'graph-prepare-cold': 'pnpm graph prepare (cold)',
  'graph-prepare-warm': 'pnpm graph prepare (warm)',
};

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
  graphPrepareSeed: GraphPrepareVerification | undefined;
  lastCheckCacheRevision: string | null;
  lastCheckStartedAt: string | undefined;
}

function removeStaleTypecheckConfig(fixtureRoot: string): void {
  const stray = path.join(fixtureRoot, '__typecheck__/tsconfig.json');
  if (existsSync(stray)) {
    rmSync(stray, { force: true });
  }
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

async function seedCheckWarm(options: {
  readonly fixtureRoot: string;
  readonly runDirectory: string;
  readonly seedCaseId: string;
  readonly seedName: string;
  readonly state: RunnerState;
}): Promise<void> {
  const liminaDirectory = path.join(options.fixtureRoot, '.limina');
  rmSync(liminaDirectory, { force: true, recursive: true });
  await invokeBenchmarkLimina({
    args: ['check'],
    caseId: options.seedCaseId,
    cli,
    dryRun: false,
    fixtureRoot: options.fixtureRoot,
    folder: path.join(options.runDirectory, options.seedCaseId),
    isWalltime: false,
    name: options.seedName,
  });
  const seeded = observeCheckSnapshot(options.fixtureRoot);
  options.state.lastCheckStartedAt = seeded.startedAt;
  options.state.lastCheckCacheRevision = seeded.cacheRevision;
  options.state.checkWarm = true;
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
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : { ...observeGraphPrepareArtifacts(options.fixtureRoot) };
    if (!options.dryRun) {
      options.state.graphPrepareSeed =
        verification as unknown as GraphPrepareVerification;
      options.state.checkWarm = false;
      options.state.buildWarm = false;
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
        name: 'seed: pnpm graph prepare (warm)',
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

  if (caseId === 'check-cold') {
    if (!options.dryRun) {
      rmSync(liminaDirectory, { force: true, recursive: true });
    }
    const timing = await invokeBenchmarkLimina({
      args: ['check'],
      caseId,
      cli,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
    });
    const verification = options.dryRun
      ? { dryRun: true }
      : { ...observeCheckSnapshot(options.fixtureRoot) };
    if (!options.dryRun && 'startedAt' in verification) {
      options.state.lastCheckStartedAt = verification.startedAt;
      options.state.lastCheckCacheRevision =
        (verification.cacheRevision as string | null) ?? null;
    }
    options.state.checkWarm = true;
    options.state.graphPrepareSeed = undefined;
    return { caseId, name, ...timing, verification };
  }

  if (caseId === 'check-warm') {
    if (!options.dryRun && !options.state.checkWarm) {
      await seedCheckWarm({
        fixtureRoot: options.fixtureRoot,
        runDirectory: options.runDirectory,
        seedCaseId: 'seed-check-warm',
        seedName: 'seed: pnpm check (warm)',
        state: options.state,
      });
    }
    const timing = await invokeBenchmarkLimina({
      args: ['check'],
      caseId,
      cli,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder,
      isWalltime: options.isWalltime,
      name,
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

  if (caseId === 'check-edit-leaf') {
    if (!options.dryRun && !options.state.checkWarm) {
      await seedCheckWarm({
        fixtureRoot: options.fixtureRoot,
        runDirectory: options.runDirectory,
        seedCaseId: 'seed-check-edit-leaf',
        seedName: 'seed: pnpm check (incremental leaf edit)',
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
      const timing = await invokeBenchmarkLimina({
        args: ['check'],
        caseId,
        cli,
        dryRun: options.dryRun,
        fixtureRoot: options.fixtureRoot,
        folder,
        isWalltime: options.isWalltime,
        name,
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
        options.state.checkWarm = false;
        options.state.graphPrepareSeed = undefined;
        options.state.lastCheckCacheRevision = null;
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
    const timing = await invokeBenchmarkLimina({
      args: ['build', PNPM_BUILD_TARGET],
      caseId,
      cli,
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
    options.state.graphPrepareSeed = undefined;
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
    await invokeBenchmarkLimina({
      args: ['build', PNPM_BUILD_TARGET],
      caseId: 'seed-build-warm',
      cli,
      dryRun: false,
      fixtureRoot: options.fixtureRoot,
      folder: seedFolder,
      isWalltime: false,
      name: 'seed: pnpm build (warm)',
    });
    observeBuildCompliance(options.fixtureRoot, seedFolder);
    options.state.buildWarm = true;
  }

  const timing = await invokeBenchmarkLimina({
    args: ['build', PNPM_BUILD_TARGET],
    caseId,
    cli,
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
      'Usage: pnpm run bench:pnpm -- [--suite graph|check|build|all] [--cases c1,c2] [--fixture DIRECTORY] [--walltime] [--output DIRECTORY] [--dry-run]\n' +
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
  const identity = codeIdentity(cliRepo, 'dist');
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
    graphPrepareSeed: undefined,
    lastCheckCacheRevision: null,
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
