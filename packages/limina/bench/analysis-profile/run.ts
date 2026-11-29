import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Bench } from 'tinybench';
import type { AnalysisProfile } from '../../src/application/analysis/observability';
import {
  codeIdentity,
  hashFiles,
  physicalPath,
  pnpm,
  writeJson,
} from '../cli-benchmark';
import { cases, checkedWork, editSeed, type Scenario, seed } from './fixture';
import { checkCollector, runProcess } from './process';
import { checkedProfile } from './profile';
import {
  type Arm,
  arms,
  type Pair,
  randomIndex,
  shuffled,
  summarize,
} from './statistics';

const repo = path.resolve(import.meta.dirname, '../../../..');

function parseOptions() {
  // Keep the original "--cases cold warm" spelling with the standard Node parser.
  const arguments_: string[] = [];
  const input = process.argv.slice(2);
  for (let index = 0; index < input.length; index++) {
    if (input[index] === '--cases') {
      assert.ok(
        index + 1 < input.length && !input[index + 1].startsWith('-'),
        '--cases requires a case',
      );
      while (index + 1 < input.length && !input[index + 1].startsWith('-'))
        arguments_.push('--cases', input[++index]);
    } else if (input[index] === '--seed' && /^-\d+$/u.test(input[index + 1]))
      arguments_.push(`--seed=${input[++index]}`);
    else arguments_.push(input[index]);
  }
  const { values } = parseArgs({
    args: arguments_,
    options: {
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      output: { type: 'string' },
      entry: { type: 'string', default: 'dist' },
      cases: { type: 'string', multiple: true },
      pairs: { type: 'string', default: '10' },
      seed: { type: 'string', default: '1709' },
      'setup-workers': { type: 'string', default: '2' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'Usage: pnpm run bench:analysis-profile --baseline BASE --candidate CANDIDATE --output DIRECTORY [--entry dist|source] [--cases cold warm changed framework concurrent] [--pairs N] [--seed N] [--setup-workers 1|2|3]\n',
    );
    return null;
  }
  const selected = values.cases ?? cases;
  function isCase(value: string): value is Scenario {
    return (cases as readonly string[]).includes(value);
  }
  assert.ok(
    selected.every(isCase) && new Set(selected).size === selected.length,
    'invalid or duplicate cases',
  );
  const { entry } = values;
  assert.ok(entry === 'dist' || entry === 'source', 'invalid --entry');
  function integer(value: string) {
    const n = Number(value);
    assert.ok(
      /^[+-]?\d+$/u.test(value) && Number.isSafeInteger(n),
      'expected an integer',
    );
    return n;
  }
  const count = integer(values.pairs);
  const workers = integer(values['setup-workers']);
  assert.ok(
    count > 0 && workers >= 1 && workers <= 3,
    'expected positive pairs and 1 to 3 setup workers',
  );
  assert.ok(
    values.baseline && values.candidate && values.output,
    '--baseline, --candidate and --output are required',
  );
  const baseline = realpathSync(values.baseline);
  const candidate = realpathSync(values.candidate);
  const output = physicalPath(path.resolve(values.output));
  for (const root of [baseline, candidate]) {
    const relative = path.relative(root, output);
    assert.ok(
      relative === '..' ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative),
      '--output must be outside both measured checkouts',
    );
  }
  return {
    baseline,
    candidate,
    output,
    entry,
    cases: selected,
    pairs: count,
    seed: integer(values.seed),
    setup_workers: workers,
  } as const;
}

type Options = NonNullable<ReturnType<typeof parseOptions>>;
interface Trial {
  arm: Arm;
  folder: string;
  cli: string;
  work: string;
}

function command(trial: Trial, scenario: Scenario, isProfiled: boolean) {
  return [
    trial.cli,
    'check',
    ...(scenario === 'concurrent' ? [] : ['probe']),
    ...(isProfiled ? ['--profile'] : []),
  ];
}

async function prepare(trial: Trial, scenario: Scenario, modules: string) {
  mkdirSync(trial.folder);
  seed(trial.work, scenario, modules);
  if (scenario === 'cold') return;
  const log = path.join(trial.folder, 'seed.log');
  const child = await runProcess(
    command(trial, scenario, false),
    trial.work,
    log,
  );
  assert.equal(child.exit, 0, `seed failed: ${log}`);
  checkedWork(trial.work, scenario);
  editSeed(trial.work, scenario);
}

function readSample(
  trial: Trial,
  scenario: Scenario,
  child: Awaited<ReturnType<typeof runProcess>>,
) {
  const directory = path.join(trial.work, '.limina/profiles');
  const profiles = existsSync(directory)
    ? readdirSync(directory).filter((p) => p.endsWith('.json'))
    : [];
  const isProfile = trial.arm === 'new-on';
  const artifact = path.join(trial.folder, 'profile.json');
  if (isProfile && profiles.length === 1)
    copyFileSync(path.join(directory, profiles[0]), artifact);
  assert.ok(
    child.exit === 0 &&
      readFileSync(path.join(trial.folder, 'child.log'), 'utf8').includes(
        '[pass] graph check',
      ),
    `check failed (exit ${child.exit}): ${trial.folder}`,
  );
  const work = checkedWork(trial.work, scenario);
  assert.equal(profiles.length, Number(isProfile), 'unexpected profile count');
  return {
    elapsedMs: child.elapsedMs,
    process: child,
    work,
    profileEvidence: isProfile
      ? [
          checkedProfile(
            JSON.parse(readFileSync(artifact, 'utf8')) as AnalysisProfile,
            scenario,
          ),
        ]
      : [],
    profileBytes: isProfile ? statSync(artifact).size : 0,
  };
}
type Sample = ReturnType<typeof readSample>;

async function runPair(
  trials: Trial[],
  scenario: Scenario,
  modules: string,
  workers: number,
  run: string,
) {
  function recordFailure(
    trial: Trial,
    stage: 'setup' | 'measurement',
    error: unknown,
  ): never {
    writeJson(path.join(run, 'failure.json'), {
      sample: path.basename(trial.folder),
      stage,
      error: String(error),
    });
    throw error;
  }
  // A barrier between preparation and measurement excludes concurrent seed CPU.
  for (let index = 0; index < trials.length; index += workers) {
    const batch = trials.slice(index, index + workers);
    const results = await Promise.allSettled(
      batch.map((t) => prepare(t, scenario, modules)),
    );
    for (const [index, result] of results.entries())
      if (result.status === 'rejected')
        recordFailure(batch[index], 'setup', result.reason);
  }
  const suite = new Bench({ time: 0, iterations: 1, throws: true });
  const samples: Partial<Pair<Sample>> = {};
  for (const trial of trials) {
    const log = path.join(trial.folder, 'child.log');
    const result: { child?: Awaited<ReturnType<typeof runProcess>> } = {};
    suite.add(
      trial.arm,
      async () => {
        try {
          result.child = await runProcess(
            command(trial, scenario, trial.arm === 'new-on'),
            trial.work,
            log,
          );
        } catch (error) {
          recordFailure(trial, 'measurement', error);
        }
      },
      {
        afterEach() {
          try {
            assert.ok(result.child);
            assert.equal(
              samples[trial.arm],
              undefined,
              'repeated CLI measurement',
            );
            const sample = readSample(trial, scenario, result.child);
            writeJson(path.join(trial.folder, 'sample.json'), sample);
            samples[trial.arm] = sample;
          } catch (error) {
            recordFailure(trial, 'measurement', error);
          }
        },
      },
    );
  }
  const tasks = await suite.run();
  for (const task of tasks)
    assert.equal(task.runs, 1, 'expected one measured CLI per arm');
  const old = samples['old-off'];
  const candidate = samples['new-off'];
  const profiled = samples['new-on'];
  assert.ok(old && candidate && profiled, 'missing CLI sample');
  assert.deepEqual(
    candidate.work,
    old.work,
    'baseline and candidate graph files or checks differ',
  );
  assert.deepEqual(
    profiled.work,
    old.work,
    'profiling changed graph files or checks',
  );
  return { 'old-off': old, 'new-off': candidate, 'new-on': profiled };
}

async function runBenchmark(options: Options) {
  const pin = pnpm(repo, ['config', 'get', 'nodeVersion']);
  assert.equal(process.versions.node, pin, `use repository Node ${pin}`);
  const roots = [options.baseline, options.candidate];
  const clis = roots.map((root) =>
    realpathSync(
      path.join(
        root,
        'packages/limina',
        options.entry === 'dist' ? 'dist/bin/limina.js' : 'bin/limina.js',
      ),
    ),
  );
  const modules = path.join(options.baseline, 'packages/limina/node_modules');
  const identity = () => roots.map((root) => codeIdentity(root, options.entry));
  const hashes = identity();
  mkdirSync(options.output, { recursive: true });
  const run = mkdtempSync(path.join(options.output, `${options.entry}-`));
  process.stdout.write(`${run}\n`);
  try {
    const collector = checkCollector();
    writeJson(path.join(run, 'environment.json'), {
      processSampleVersion: 2,
      collector,
      args: { ...options, output: run },
      codeHashes: hashes,
      harnessHash: hashFiles(repo, [
        'packages/limina/bench/analysis-profile',
        'packages/limina/bench/cli-benchmark.ts',
        'packages/limina/src/application/analysis/observability-summary.ts',
        'pnpm-lock.yaml',
      ]),
      fixtureTools: Object.fromEntries(
        ['typescript', 'vue', 'vue-tsc'].map((name) => [
          name,
          JSON.parse(
            readFileSync(path.join(modules, name, 'package.json'), 'utf8'),
          ).version,
        ]),
      ),
      metrics: {
        elapsedMs:
          'wall time from spawning the CLI through exit (milliseconds)',
        exit:
          process.platform === 'win32'
            ? 'Node child exit code; 1 if unavailable'
            : 'Hyperfine exit code; signal N is encoded as 128 + N',
        firstReceiptUs:
          'profiled CLI command start through complete materialization receipt',
        oldOffToNewOff:
          'wall-clock comparison with profiling disabled on both checkouts',
        newOffToNewOn:
          'wall-clock profiling overhead on the candidate checkout',
        cpuMs:
          'child user + system CPU milliseconds (OS accounting); null on Windows',
        maxRssBytes:
          'child high-water RSS in bytes (OS accounting) on Linux and macOS',
        budget:
          'ratio of medians; 10,000 paired bootstrap replicates; percentile 95% interval',
      },
      random: 'sha256-counter-u32be-v1',
      node: process.execPath,
      version: process.version,
      platform: [os.type(), os.release(), os.arch()].join('-'),
      cpus: os.cpus().length,
      load: process.platform === 'win32' ? null : os.loadavg(),
    });
    const collected = new Map<Scenario, Pair<Sample>[]>();
    for (const scenario of options.cases) collected.set(scenario, []);
    const index = randomIndex(options.seed);
    for (let number = 0; number < options.pairs; number++) {
      for (const scenario of shuffled(options.cases, index)) {
        const trials = shuffled(arms, index).map((arm) => {
          const folder = path.join(
            run,
            `${String(number).padStart(3, '0')}-${scenario}-${arm}`,
          );
          return {
            arm,
            folder,
            cli: clis[Number(arm !== 'old-off')],
            work: path.join(folder, 'workspace'),
          };
        });
        const samples = await runPair(
          trials,
          scenario,
          modules,
          options.setup_workers,
          run,
        );
        collected.get(scenario)!.push(samples);
        process.stdout.write(`${scenario} ${number + 1}/${options.pairs}\n`);
      }
    }
    assert.deepEqual(identity(), hashes, 'runtime changed during measurement');
    writeJson(
      path.join(run, 'summary.json'),
      Object.fromEntries(
        [...collected].map(([scenario, pairs]) => [scenario, summarize(pairs)]),
      ),
    );
  } catch (error) {
    const failure = path.join(run, 'failure.json');
    if (!existsSync(failure)) writeJson(failure, { error: String(error) });
    throw error;
  }
}
const options = parseOptions();
if (options) await runBenchmark(options);
