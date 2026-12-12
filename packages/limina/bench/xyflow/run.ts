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

const XYFLOW_BENCHMARK_REPO = 'senaoxi/xyflow';
const XYFLOW_BENCHMARK_REF = 'benchmark/limina';

const repo = path.resolve(import.meta.dirname, '../../../..');
const distribution = path.join(cliRepo, 'packages/limina/dist');
const cli = path.join(distribution, 'bin/limina.js');
const leafEditRelativePath =
  'packages/svelte/src/lib/components/Attribution/Attribution.svelte';
const leafEditMarker = '\n<!-- limina-benchmark-leaf-edit -->\n';
const producerEditRelativePath = 'packages/system/src/utils/attribution.ts';
const producerEditMarker = '\n// limina-benchmark-producer-edit\n';

const suites = {
  all: [
    'graph-prepare-cold',
    'graph-prepare-warm',
    'check-cold',
    'check-warm',
    'check-edit-leaf',
    'check-edit-producer',
  ],
  check: ['check-cold', 'check-warm', 'check-edit-leaf', 'check-edit-producer'],
  graph: ['graph-prepare-cold', 'graph-prepare-warm'],
} as const;

type SuiteName = keyof typeof suites;
type BenchmarkCase = (typeof suites.all)[number];

const walltimeNames: Record<BenchmarkCase, string> = {
  'check-cold': 'xyflow check (cold)',
  'check-edit-leaf': 'xyflow check (incremental svelte leaf edit)',
  'check-edit-producer': 'xyflow check (incremental producer fan-out edit)',
  'check-warm': 'xyflow check (warm)',
  'graph-prepare-cold': 'xyflow graph prepare (cold)',
  'graph-prepare-warm': 'xyflow graph prepare (warm)',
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
  graphPrepareSeed: GraphPrepareVerification | undefined;
  lastCheckCacheRevision: string | null;
  lastCheckStartedAt: string | undefined;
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

async function runEditCheckCase(options: {
  readonly caseId: 'check-edit-leaf' | 'check-edit-producer';
  readonly dryRun: boolean;
  readonly editMarker: string;
  readonly editRelativePath: string;
  readonly fixtureRoot: string;
  readonly folder: string;
  readonly isWalltime: boolean;
  readonly name: string;
  readonly runDirectory: string;
  readonly seedCaseId: string;
  readonly seedName: string;
  readonly state: RunnerState;
}): Promise<CaseResult> {
  if (!options.dryRun && !options.state.checkWarm) {
    await seedCheckWarm({
      fixtureRoot: options.fixtureRoot,
      runDirectory: options.runDirectory,
      seedCaseId: options.seedCaseId,
      seedName: options.seedName,
      state: options.state,
    });
  }
  const editPath = path.join(options.fixtureRoot, options.editRelativePath);
  const original = readFileSync(editPath, 'utf8');
  const originalStat = statSync(editPath);
  try {
    if (!options.dryRun) {
      writeFileSync(editPath, `${original}${options.editMarker}`, 'utf8');
    }
    const timing = await invokeBenchmarkLimina({
      args: ['check'],
      caseId: options.caseId,
      cli,
      dryRun: options.dryRun,
      fixtureRoot: options.fixtureRoot,
      folder: options.folder,
      isWalltime: options.isWalltime,
      name: options.name,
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
    return {
      caseId: options.caseId,
      name: options.name,
      ...timing,
      verification,
    };
  } finally {
    if (!options.dryRun) {
      writeFileSync(editPath, original, 'utf8');
      utimesSync(editPath, originalStat.atime, originalStat.mtime);
      // The persisted cache now reflects the edited source, so subsequent warm runs must re-seed.
      options.state.checkWarm = false;
      options.state.graphPrepareSeed = undefined;
      options.state.lastCheckCacheRevision = null;
    }
  }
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
        name: 'seed: xyflow graph prepare (warm)',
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
        seedName: 'seed: xyflow check (warm)',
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
    return runEditCheckCase({
      ...options,
      caseId,
      editMarker: leafEditMarker,
      editRelativePath: leafEditRelativePath,
      folder,
      name,
      seedCaseId: 'seed-check-edit-leaf',
      seedName: 'seed: xyflow check (incremental svelte leaf edit)',
    });
  }

  return runEditCheckCase({
    ...options,
    caseId,
    editMarker: producerEditMarker,
    editRelativePath: producerEditRelativePath,
    folder,
    name,
    seedCaseId: 'seed-check-edit-producer',
    seedName: 'seed: xyflow check (incremental producer fan-out edit)',
  });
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
      'Usage: pnpm run bench:xyflow -- [--suite graph|check|all] [--cases c1,c2] [--fixture DIRECTORY] [--walltime] [--output DIRECTORY] [--dry-run]\n' +
        `Fixture: ${XYFLOW_BENCHMARK_REPO}@${XYFLOW_BENCHMARK_REF}\n`,
    );
    return;
  }

  const fixtureInput =
    values.fixture ??
    process.env.LIMINA_XYFLOW_FIXTURE ??
    path.resolve(repo, '../xyflow');
  const fixtureRoot = realpathSync(path.resolve(fixtureInput));
  assert.ok(
    existsSync(path.join(fixtureRoot, 'limina.config.mjs')),
    `Expected Limina-configured xyflow checkout at ${fixtureRoot}`,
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
    'output directory must be outside both limina and xyflow checkouts',
  );

  const identity = codeIdentity(cliRepo, 'dist');
  mkdirSync(outputRoot, { recursive: true });
  const runDirectory = mkdtempSync(path.join(outputRoot, 'xyflow-bench-'));
  process.stdout.write(`${runDirectory}\n`);

  const environment = {
    codeHash: identity,
    constrainedMemoryBytes: process.constrainedMemory(),
    cpus: os.cpus().length,
    fixtureCommit: readGitHead(fixtureRoot),
    fixtureRef: `${XYFLOW_BENCHMARK_REPO}@${XYFLOW_BENCHMARK_REF}`,
    fixtureRoot,
    heapSizeLimitBytes: v8.getHeapStatistics().heap_size_limit,
    instrument: isWalltime ? 'codspeed-walltime' : 'local-walltime',
    liminaVersion: readJsonVersion(path.join(distribution, 'package.json')),
    node: process.versions.node,
    platform: `${os.type()}-${os.release()}-${os.arch()}`,
    svelteCheckVersion: readJsonVersion(
      path.join(
        fixtureRoot,
        'packages/svelte/node_modules/svelte-check/package.json',
      ),
    ),
    svelteVersion: readJsonVersion(
      path.join(
        fixtureRoot,
        'packages/svelte/node_modules/svelte/package.json',
      ),
    ),
    totalMemoryBytes: os.totalmem(),
    tscVersion: readJsonVersion(
      path.join(fixtureRoot, 'node_modules/typescript/package.json'),
    ),
    vueTscVersion: readJsonVersion(
      path.join(fixtureRoot, 'node_modules/vue-tsc/package.json'),
    ),
    vueVersion: readJsonVersion(
      path.join(fixtureRoot, 'packages/vue/node_modules/vue/package.json'),
    ),
  };
  writeJson(path.join(runDirectory, 'environment.json'), environment);

  const state: RunnerState = {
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
