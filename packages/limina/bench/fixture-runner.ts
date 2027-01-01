import {
  argumentsFor,
  installedCommand,
  type Project,
  projects,
  type Scenario,
  type Task,
} from '@limina/ecosystem-ci';
import {
  assertCompliantBuildOutputs,
  cleanBuildOutputs,
  verifyBuildOutputs,
} from '@limina/ecosystem-ci/pnpm';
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
  hashFiles,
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

interface Fixture {
  readonly project: Project;
  readonly usage: string;
  readonly config?: string;
  readonly validate?: (fixtureRoot: string) => void;
  readonly prepare?: (fixtureRoot: string, isDryRun: boolean) => void;
  readonly invocation?: () => Pick<
    Parameters<typeof invokeBenchmarkLimina>[0],
    'env'
  >;
  readonly metadata: (
    version: (packageDirectory: string) => string | null,
  ) => Record<string, number | string | null | undefined>;
}

export function memoryStats() {
  return {
    constrainedMemoryBytes: process.constrainedMemory(),
    cpus: os.cpus().length,
    heapSizeLimitBytes: v8.getHeapStatistics().heap_size_limit,
    totalMemoryBytes: os.totalmem(),
  };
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
  { task, phase }: Scenario,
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
    const report = verifyBuildOutputs({ fixtureRoot, scope: 'pnpm' });
    writeJson(path.join(folder, 'verify-build-outputs.json'), report);
    assertCompliantBuildOutputs(report);
    seeds.build = true;
    if (isCold) {
      seeds.check = undefined;
      seeds.graph = undefined;
    }
    return report.counts;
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
  readonly installed: boolean;
  readonly cli: string;
  readonly seeds: Seeds;
}

async function runCase(benchmark: Scenario, context: RunContext) {
  const { fixture, fixtureRoot, runDirectory, isDryRun, installed, seeds } =
    context;
  const { caseId, label, task, phase } = benchmark;
  const name = `${projects[fixture.project].checkout} ${label}`;
  const commandArguments = argumentsFor(task);
  async function invoke(isSeeding: boolean) {
    const id = isSeeding ? `seed-${caseId}` : caseId;
    const seedName = task.kind === 'check' && task.mode ? id : name;
    const folder = path.join(runDirectory, id);
    const timing = await invokeBenchmarkLimina({
      ...fixture.invocation?.(),
      args: commandArguments,
      caseId: id,
      cli: context.cli,
      command: installed ? installedCommand(fixtureRoot, task) : undefined,
      dryRun: isDryRun,
      fixtureRoot,
      folder,
      name: isSeeding ? `seed: ${seedName}` : name,
    });
    const verification = isDryRun
      ? { dryRun: true }
      : verify(benchmark, seeds, fixtureRoot, folder, isSeeding);
    const observation = installed ? { command: timing.command } : timing;
    return { caseId, name, ...observation, verification };
  }

  if (!isDryRun && (phase === 'cold' || !hasSeed(seeds, task))) {
    if (task.kind === 'build')
      cleanBuildOutputs({ cleanBuildInfo: true, fixtureRoot, scope: 'pnpm' });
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

function selectCases(
  suites: Readonly<Record<string, readonly Scenario[]>> & {
    readonly all: readonly Scenario[];
  },
  suite: string,
  cases?: string,
) {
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
      installed: { default: false, type: 'boolean' },
    },
  });
  const { checkout, ref, suites } = projects[fixture.project];
  const fixtureRepo = `senaoxi/${checkout}`;
  if (values.help) {
    process.stdout.write(
      `Usage: pnpm run bench:${fixture.usage} [--cases c1,c2] [--fixture DIRECTORY] [--output DIRECTORY] [--dry-run]\nFixture: ${fixtureRepo}@${ref}\n`,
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
    const expected = ref;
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
  const { installed, 'dry-run': isDryRun } = values;
  const distribution = installed
    ? path.join(fixtureRoot, 'node_modules/limina')
    : path.join(cliRepo, 'packages/limina/dist');
  const cli = path.join(distribution, 'bin/limina.js');
  assert.ok(existsSync(cli), `Missing Limina distribution: ${cli}`);
  const selected = selectCases(suites, values.suite, values.cases);
  const outputRoot = physicalPath(path.resolve(values.output));
  assert.ok(
    !isInside(repo, outputRoot) && !isInside(fixtureRoot, outputRoot),
    `output directory must be outside both limina and ${checkout} checkouts`,
  );

  fixture.prepare?.(fixtureRoot, isDryRun);
  const identify = () =>
    installed
      ? hashFiles(distribution, [
          'bin/limina.js',
          'cli.js',
          'index.js',
          'package.json',
        ])
      : codeIdentity(cliRepo, 'dist');
  const identity = identify();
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
    instrument: installed ? 'ecosystem' : 'local-walltime',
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
    installed,
    cli,
    seeds: { build: false },
  };
  const results = [];
  for (const benchmark of selected) {
    results.push(await runCase(benchmark, context));
  }
  assert.equal(
    identify(),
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
