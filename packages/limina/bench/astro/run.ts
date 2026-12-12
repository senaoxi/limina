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
  createBenchmarkChildEnvironment,
  physicalPath,
  writeJson,
} from '../cli-benchmark';
import {
  invokeBenchmarkLimina,
  isInside,
  observeCheckSnapshot,
  readGitHead,
  readJsonVersion,
} from '../walltime-harness';

const ASTRO_BENCHMARK_REPO = 'senaoxi/astro';
const ASTRO_BENCHMARK_REF = 'benchmark/limina';
const ASTRO_PIPELINE = 'astro-pilot';

const repo = path.resolve(import.meta.dirname, '../../../..');
const distribution = path.join(cliRepo, 'packages/limina/dist');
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
  lastCheckCacheRevision: string | null;
  lastCheckStartedAt: string | undefined;
}

function observeAstroCheckSnapshot(
  fixtureRoot: string,
  previousStartedAt?: string,
) {
  // A managed declaration handoff can finish the check in a freshly collected
  // execution view that has no analysis cache to publish.
  return observeCheckSnapshot(fixtureRoot, {
    allowWarnings: true,
    previousStartedAt,
    requireAnalysisCache: false,
  });
}

async function invokeAstroLimina(options: {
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
  return invokeBenchmarkLimina({
    args: options.args,
    basePath: childEnvironment[resolvePathKey(childEnvironment)],
    caseId: options.caseId,
    cli,
    diagnosticTimeoutMs: 300_000,
    dryRun: options.dryRun,
    env: childEnvironment,
    fixtureRoot: options.fixtureRoot,
    folder: options.folder,
    isWalltime: options.isWalltime,
    name: options.name,
  });
}

async function seedWarmCheck(options: {
  readonly fixtureRoot: string;
  readonly runDirectory: string;
  readonly seedCaseId: string;
  readonly seedName: string;
  readonly state: RunnerState;
}): Promise<void> {
  const liminaDirectory = path.join(options.fixtureRoot, '.limina');
  rmSync(liminaDirectory, { force: true, recursive: true });
  await invokeAstroLimina({
    args: checkArguments,
    caseId: options.seedCaseId,
    dryRun: false,
    fixtureRoot: options.fixtureRoot,
    folder: path.join(options.runDirectory, options.seedCaseId),
    isWalltime: false,
    name: options.seedName,
  });
  const seeded = observeAstroCheckSnapshot(options.fixtureRoot);
  options.state.lastCheckStartedAt = seeded.startedAt;
  options.state.lastCheckCacheRevision = seeded.cacheRevision;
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
    const timing = await invokeAstroLimina({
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
      : { ...observeAstroCheckSnapshot(options.fixtureRoot) };
    if (!options.dryRun && 'startedAt' in verification) {
      options.state.lastCheckStartedAt = verification.startedAt;
      options.state.lastCheckCacheRevision =
        (verification.cacheRevision as string | null) ?? null;
    }
    options.state.checkWarm = true;
    return { caseId, name, ...timing, verification };
  }

  if (caseId === 'check-warm') {
    if (!options.dryRun && !options.state.checkWarm) {
      await seedWarmCheck({
        fixtureRoot: options.fixtureRoot,
        runDirectory: options.runDirectory,
        seedCaseId: 'seed-check-warm',
        seedName: 'seed: astro check (warm)',
        state: options.state,
      });
    }
    const timing = await invokeAstroLimina({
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
      : (() => {
          const observed = observeAstroCheckSnapshot(
            options.fixtureRoot,
            options.state.lastCheckStartedAt,
          );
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

  if (!options.dryRun && !options.state.checkWarm) {
    await seedWarmCheck({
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
    const timing = await invokeAstroLimina({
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
      : {
          ...observeAstroCheckSnapshot(
            options.fixtureRoot,
            options.state.lastCheckStartedAt,
          ),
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

  const identity = codeIdentity(cliRepo, 'dist');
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
