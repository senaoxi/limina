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
import { parse as parseYaml } from 'yaml';
import {
  cliRepo,
  codeIdentity,
  physicalPath,
  writeJson,
} from './cli-benchmark';
import {
  type CheckSnapshotVerification,
  type GraphPrepareVerification,
  invokeBenchmarkLimina,
  isInside,
  observeCheckSnapshot,
  observeGraphPrepareArtifacts,
  readGitHead,
  readJsonVersion,
} from './walltime-harness';

const repo = path.resolve(import.meta.dirname, '../../..');
const distribution = path.join(cliRepo, 'packages/limina/dist');
const cli = path.join(distribution, 'bin/limina.js');

interface Edit {
  readonly kind: 'leaf' | 'producer';
  readonly description: string;
  readonly file: string;
  readonly marker: string;
}

export function leafEdit(file: string): Edit {
  return {
    kind: 'leaf',
    description: 'incremental leaf edit',
    file,
    marker: '\n// limina-benchmark-leaf-edit\n',
  };
}

type Task =
  | { readonly kind: 'graph' }
  | {
      readonly kind: 'check';
      readonly mode?: 'tsc' | 'tsgo';
      readonly pipeline?: string;
      readonly edits: readonly Edit[];
      readonly snapshot?: {
        readonly allowWarnings?: boolean;
        readonly requireAnalysisCache?: boolean;
      };
    }
  | {
      readonly kind: 'build';
      readonly target: string;
      readonly clean: (fixtureRoot: string) => void;
      readonly verify: (
        fixtureRoot: string,
        folder: string,
      ) => Record<string, unknown>;
    };

interface BenchmarkCase {
  readonly caseId: string;
  readonly label: string;
  readonly phase: 'cold' | 'warm' | Edit;
  readonly task: Task;
}

export function casesFor(task: Task): readonly BenchmarkCase[] {
  const mode = task.kind === 'check' ? task.mode : undefined;
  const command = task.kind === 'graph' ? 'graph prepare' : task.kind;
  const prefix = mode ?? command.replace(' ', '-');
  const phases = [
    'cold',
    'warm',
    ...(task.kind === 'check' ? task.edits : []),
  ] as const;
  return phases.map((phase) => {
    const suffix = typeof phase === 'string' ? phase : `edit-${phase.kind}`;
    const description = typeof phase === 'string' ? phase : phase.description;
    return {
      caseId: `${prefix}-${suffix}`,
      label: `${command} (${mode ? `${mode}, ` : ''}${description})`,
      phase,
      task,
    };
  });
}

export const graphCases = casesFor({ kind: 'graph' });

interface Fixture {
  readonly checkout: string;
  readonly usage: string;
  readonly suites: {
    readonly all: readonly BenchmarkCase[];
    readonly [key: string]: readonly BenchmarkCase[];
  };
  readonly config?: string;
  readonly validate?: (fixtureRoot: string) => void;
  readonly prepare?: (fixtureRoot: string, isDryRun: boolean) => void;
  readonly invocation?: () => Pick<
    Parameters<typeof invokeBenchmarkLimina>[0],
    'basePath' | 'diagnosticTimeoutMs' | 'env' | 'timeoutMs'
  >;
  readonly metadata: (
    version: (packageDirectory: string) => string | null,
  ) => Record<string, number | string | null | undefined>;
}

// Keep the checkout SHA in one place for Actions and local benchmarks.
function pinnedCommit(fixtureRepo: string): string {
  const { jobs } = parseYaml(
    readFileSync(path.join(repo, '.github/workflows/codspeed.yml'), 'utf8'),
  ) as {
    jobs: Record<
      string,
      { steps?: { with?: { repository?: string; ref?: string } }[] }
    >;
  };
  const sha = Object.values(jobs)
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.with?.repository === fixtureRepo)?.with?.ref;
  assert.ok(
    sha && /^[0-9a-f]{40}$/u.test(sha),
    `Missing pinned commit for ${fixtureRepo}`,
  );
  return sha;
}

export function memoryStats() {
  return {
    constrainedMemoryBytes: process.constrainedMemory(),
    cpus: os.cpus().length,
    heapSizeLimitBytes: v8.getHeapStatistics().heap_size_limit,
    totalMemoryBytes: os.totalmem(),
  };
}

function argumentsFor(task: Task): readonly string[] {
  if (task.kind === 'graph') return ['graph', 'prepare'];
  if (task.kind === 'build') return ['build', task.target];
  if (task.mode === 'tsgo') return ['check', '--mode', 'tsgo'];
  return task.pipeline ? ['check', task.pipeline] : ['check'];
}

interface Seeds {
  build: boolean;
  check?: { readonly task: Task; readonly snapshot: CheckSnapshotVerification };
  graph?: GraphPrepareVerification;
}

function hasSeed(seeds: Seeds, task: Task): boolean {
  if (task.kind === 'graph') return seeds.graph !== undefined;
  return task.kind === 'build' ? seeds.build : seeds.check?.task === task;
}

function verify(
  { task, phase }: BenchmarkCase,
  seeds: Seeds,
  fixtureRoot: string,
  folder: string,
  isSeeding: boolean,
) {
  const isCold = phase === 'cold';
  if (task.kind === 'graph') {
    const graph = observeGraphPrepareArtifacts(
      fixtureRoot,
      isCold ? undefined : seeds.graph,
    );
    if (isCold || isSeeding) seeds.graph = graph;
    if (isCold) {
      seeds.check = undefined;
      seeds.build = false;
    }
    return graph;
  }
  if (task.kind === 'build') {
    const counts = task.verify(fixtureRoot, folder);
    seeds.build = true;
    if (isCold) {
      seeds.check = undefined;
      seeds.graph = undefined;
    }
    return counts;
  }

  const previous = isCold || isSeeding ? undefined : seeds.check?.snapshot;
  const snapshot = observeCheckSnapshot(fixtureRoot, {
    ...task.snapshot,
    previousStartedAt: previous?.startedAt,
  });
  if (isCold || isSeeding) seeds.graph = undefined;
  seeds.check = { task, snapshot };
  if (phase !== 'warm' || isSeeding) return snapshot;
  return {
    ...snapshot,
    cacheReusedUnchanged:
      previous?.cacheRevision != null &&
      snapshot.cacheRevision === previous.cacheRevision,
  };
}

interface RunContext {
  readonly fixture: Fixture;
  readonly fixtureRoot: string;
  readonly runDirectory: string;
  readonly isDryRun: boolean;
  readonly isWalltime: boolean;
  readonly seeds: Seeds;
}

async function runCase(benchmark: BenchmarkCase, context: RunContext) {
  const { fixture, fixtureRoot, runDirectory, isDryRun, isWalltime, seeds } =
    context;
  const { caseId, label, task, phase } = benchmark;
  const name = `${fixture.checkout} ${label}`;
  const commandArguments = argumentsFor(task);
  async function invoke(isSeeding: boolean) {
    const id = isSeeding ? `seed-${caseId}` : caseId;
    const seedName = task.kind === 'check' && task.mode ? id : name;
    const folder = path.join(runDirectory, id);
    const timing = await invokeBenchmarkLimina({
      ...fixture.invocation?.(),
      args: commandArguments,
      caseId: id,
      cli,
      dryRun: isDryRun,
      fixtureRoot,
      folder,
      isWalltime: !isSeeding && isWalltime,
      name: isSeeding ? `seed: ${seedName}` : name,
    });
    const verification = isDryRun
      ? { dryRun: true }
      : verify(benchmark, seeds, fixtureRoot, folder, isSeeding);
    return { caseId, name, ...timing, verification };
  }

  if (!isDryRun && (phase === 'cold' || !hasSeed(seeds, task))) {
    if (task.kind === 'build') task.clean(fixtureRoot);
    rmSync(path.join(fixtureRoot, '.limina'), { force: true, recursive: true });
    if (phase !== 'cold') await invoke(true);
  }
  if (typeof phase === 'string') return invoke(false);

  const file = path.join(fixtureRoot, phase.file);
  const original = readFileSync(file, 'utf8');
  const { atime, mtime } = statSync(file);
  try {
    if (!isDryRun) writeFileSync(file, original + phase.marker, 'utf8');
    return await invoke(false);
  } finally {
    if (!isDryRun) {
      writeFileSync(file, original, 'utf8');
      utimesSync(file, atime, mtime);
      seeds.check = undefined;
      seeds.graph = undefined;
    }
  }
}

function selectCases(suites: Fixture['suites'], suite: string, cases?: string) {
  if (cases) {
    const requested = cases
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    assert.ok(requested.length > 0, '--cases must not be empty');
    return requested.map((entry) => {
      const match = suites.all.find(({ caseId }) => caseId === entry);
      assert.ok(
        match,
        `Unknown case "${entry}". Expected one of: ${suites.all.map(({ caseId }) => caseId).join(', ')}`,
      );
      return match;
    });
  }
  assert.ok(
    Object.hasOwn(suites, suite),
    `Invalid --suite "${suite}". Expected one of: ${Object.keys(suites).join(', ')}`,
  );
  return suites[suite];
}

export async function runFixtureBenchmark(
  parentEnvironment: NodeJS.ProcessEnv,
  fixture: Fixture,
): Promise<void> {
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
  const { checkout } = fixture;
  const fixtureRepo = `senaoxi/${checkout}`;
  if (values.help) {
    process.stdout.write(
      `Usage: pnpm run bench:${fixture.usage} [--cases c1,c2] [--fixture DIRECTORY] [--walltime] [--output DIRECTORY] [--dry-run]\nFixture: ${fixtureRepo}@${pinnedCommit(fixtureRepo)}\n`,
    );
    return;
  }

  const fixtureInput =
    values.fixture ??
    parentEnvironment[`LIMINA_${checkout.toUpperCase()}_FIXTURE`];
  const fixtureRoot = realpathSync(
    path.resolve(fixtureInput ?? path.join(repo, '..', checkout)),
  );
  const fixtureCommit = readGitHead(fixtureRoot);
  if (fixtureInput === undefined) {
    const expected = pinnedCommit(fixtureRepo);
    assert.equal(
      fixtureCommit,
      expected,
      `Expected ${fixtureRepo}@${expected}. Use --fixture DIRECTORY to benchmark a different checkout.`,
    );
  }
  assert.ok(
    existsSync(path.join(fixtureRoot, fixture.config ?? 'limina.config.mjs')),
    `Expected Limina-configured ${checkout} checkout at ${fixtureRoot}`,
  );
  fixture.validate?.(fixtureRoot);
  assert.ok(
    existsSync(cli),
    'Build Limina distribution with "pnpm run build" first.',
  );

  const { walltime: isWalltime, 'dry-run': isDryRun } = values;
  if (isWalltime && !isDryRun) {
    assert.ok(
      parentEnvironment.CODSPEED_RUNNER_MODE === 'walltime' &&
        Boolean(parentEnvironment.CODSPEED_PROFILE_FOLDER),
      '--walltime requires running under the CodSpeed Walltime runner',
    );
  }
  const selected = selectCases(fixture.suites, values.suite, values.cases);
  const outputRoot = physicalPath(path.resolve(values.output));
  assert.ok(
    !isInside(repo, outputRoot) && !isInside(fixtureRoot, outputRoot),
    `output directory must be outside both limina and ${checkout} checkouts`,
  );

  fixture.prepare?.(fixtureRoot, isDryRun);
  const identity = codeIdentity(cliRepo, 'dist');
  mkdirSync(outputRoot, { recursive: true });
  const runDirectory = mkdtempSync(
    path.join(outputRoot, `${checkout.toLowerCase()}-bench-`),
  );
  process.stdout.write(`${runDirectory}\n`);

  const metadata = {
    codeHash: identity,
    fixtureCommit,
    fixtureRef: fixtureCommit ? `${fixtureRepo}@${fixtureCommit}` : null,
    fixtureRoot,
    instrument: isWalltime ? 'codspeed-walltime' : 'local-walltime',
    liminaVersion: readJsonVersion(path.join(distribution, 'package.json')),
    node: process.versions.node,
    platform: `${os.type()}-${os.release()}-${os.arch()}`,
    ...fixture.metadata((packageDirectory) =>
      readJsonVersion(path.join(fixtureRoot, packageDirectory, 'package.json')),
    ),
  };
  const environment = Object.fromEntries(
    Object.entries(metadata).toSorted(([a], [b]) => a.localeCompare(b, 'en')),
  );
  writeJson(path.join(runDirectory, 'environment.json'), environment);

  const context: RunContext = {
    fixture,
    fixtureRoot,
    runDirectory,
    isDryRun,
    isWalltime,
    seeds: { build: false },
  };
  const results = [];
  for (const benchmark of selected) {
    results.push(await runCase(benchmark, context));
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
