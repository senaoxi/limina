import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  constants,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  codeIdentity,
  createBenchmarkChildEnvironment,
  physicalPath,
  writeJson,
} from './cli-benchmark';
import { measurePairs, type WalltimeRun } from './paired-walltime';
import { isInside, readGitHead } from './walltime-harness';

const { values } = parseArgs({
  options: {
    baseline: { type: 'string' },
    fixture: { type: 'string' },
    output: { type: 'string' },
    pairs: { type: 'string', default: '3' },
    suite: { type: 'string' },
  },
});
const { suite } = values;
assert.ok(
  suite && ['vue', 'typescript', 'xyflow', 'pnpm', 'astro'].includes(suite),
  'unknown suite',
);
assert.ok(
  values.baseline && values.output,
  '--baseline and --output are required',
);
assert.equal(
  Boolean(values.fixture),
  suite !== 'vue',
  'only Vue generates its own fixture',
);
const roots = {
  base: realpathSync(values.baseline),
  head: realpathSync(path.resolve(import.meta.dirname, '../../..')),
};
const fixture = values.fixture ? realpathSync(values.fixture) : undefined;
const output = physicalPath(path.resolve(values.output));
for (const root of [roots.base, roots.head, ...(fixture ? [fixture] : [])]) {
  assert.ok(!isInside(root, output), 'output must be outside the checkouts');
}
const base = readGitHead(roots.base);
const head = readGitHead(roots.head);
const fixtureCommit = fixture ? readGitHead(fixture) : undefined;
assert.ok(
  base && head && (!fixture || fixtureCommit),
  'missing checkout revision',
);
const expected = {
  base: codeIdentity(roots.base, 'dist'),
  head: codeIdentity(roots.head, 'dist'),
};
const work = path.join(output, 'work');
const driver = path.join(
  import.meta.dirname,
  suite === 'vue' ? 'vue-incremental' : suite,
  'run.ts',
);
// Refuse stale results and never reuse a caller-owned work directory.
mkdirSync(output);
const environment = {
  suite,
  base,
  head,
  fixtureCommit,
  node: process.versions.node,
  cpu: os.cpus()[0]?.model,
  platform: os.platform(),
  arch: os.arch(),
};
writeJson(path.join(output, 'environment.json'), environment);

const count = Number(values.pairs);
const { GITHUB_STEP_SUMMARY: stepSummary, ...driverEnvironment } =
  createBenchmarkChildEnvironment();
const results = measurePairs(count, (round, arm) => {
  process.stdout.write(`Preparing ${suite} pair ${round} (${arm})\n`);
  const samples = path.join(output, `pair-${round}-${arm}`);
  const driverArguments = ['--output', samples];
  if (fixture) {
    // Copy the prepared checkout, including generated inputs and relative pnpm
    // links, to the same physical path for each arm. Never share mutable outputs.
    const target = path.join(work, 'fixture');
    mkdirSync(work);
    symlinkSync(roots[arm], path.join(work, 'limina'), 'dir');
    cpSync(fixture, target, {
      mode: constants.COPYFILE_FICLONE,
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
    rmSync(path.join(target, '.limina'), { force: true, recursive: true });
    driverArguments.push('--fixture', target, '--suite', 'all');
  } else {
    driverArguments.push('--local-walltime');
  }
  process.stdout.write(`Running ${suite} pair ${round} (${arm})\n`);
  execFileSync(
    process.execPath,
    ['--import', 'tsx', driver, ...driverArguments],
    {
      cwd: roots.head,
      env: { ...driverEnvironment, LIMINA_BENCH_CLI_ROOT: roots[arm] },
      stdio: 'inherit',
    },
  );
  const entries = readdirSync(samples);
  assert.equal(entries.length, 1, 'expected one completed benchmark run');
  const file = path.join(samples, entries[0]!, 'summary.json');
  const run = JSON.parse(readFileSync(file, 'utf8')) as WalltimeRun;
  assert.equal(
    run.environment.codeHash,
    expected[arm],
    'wrong CLI distribution',
  );
  assert.equal(
    run.environment.fixtureCommit,
    fixtureCommit,
    'wrong fixture revision',
  );
  const shouldKeepBuild = suite === 'pnpm' && arm === 'head' && round === count;
  if (fixture && !shouldKeepBuild) {
    rmSync(work, { recursive: true });
  }
  return run;
});

function change(ratio: number): string {
  return `${((ratio - 1) * 100).toFixed(2)}%`;
}

const markdown = [
  `### ${suite} CLI walltime · same runner · ${base.slice(0, 8)} → ${head.slice(0, 8)}`,
  '',
  'Use only the paired results below to assess CLI regressions. CodSpeed records HEAD separately for historical trends.',
  '',
  ...(results.sameBuild
    ? [
        '**Matching CLI distribution, manifest and lockfile. Treat differences as a noise control.**',
        '',
      ]
    : []),
  count === 1
    ? 'One pair on this runner. Treat as an observation only. Dispatch three pairs to investigate.'
    : 'Three alternating pairs on this runner. Change is the median of the paired HEAD / BASE ratios. Mixed results need another run.',
  'Positive changes mean longer elapsed times.',
  '',
  '| Scenario | BASE median (ms) | HEAD median (ms) | Paired change | Individual pairs |',
  '| --- | ---: | ---: | ---: | --- |',
  ...results.cases.map(
    (row) =>
      `| ${row.name} | ${row.baseMedianMs.toFixed(1)} | ${row.headMedianMs.toFixed(1)} | ${change(row.medianRatio)} | ${row.samples.map((s) => change(s.ratio)).join(', ')}${row.mixedDirection ? ' (mixed)' : ''} |`,
  ),
  '',
].join('\n');
writeJson(path.join(output, 'comparison.json'), { ...environment, ...results });
process.stdout.write(markdown);
if (stepSummary) appendFileSync(stepSummary, markdown);
