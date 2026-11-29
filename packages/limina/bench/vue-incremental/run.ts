import assert from 'node:assert/strict';
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Bench } from 'tinybench';
import { runLimina } from '../../integration/helpers/run-limina';
import type { AnalysisProfile } from '../../src/application/analysis/observability';
import {
  codeIdentity,
  describe,
  physicalPath,
  pnpm,
  writeJson,
} from '../cli-benchmark';
import { createFixture, directExport } from './fixture';
import { checkReferences, measureProfile, type Scenario } from './observation';

const repo = path.resolve(import.meta.dirname, '../../../..');
const distribution = path.join(repo, 'packages/limina/dist');
const cli = path.join(distribution, 'bin/limina.js');
const scenarios = ['cold', 'warm', 'edited'] as const;
const metrics = ['firstReceiptUs', 'appDependencyUs'] as const;

const childEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith('LIMINA_PROFILE'),
  ),
);

async function invoke(
  work: string,
  folder: string,
  scenario: Scenario,
  log: number,
  isWalltime: boolean,
) {
  // The cold run supplies the shared seed. Only the two restored runs go to CodSpeed.
  const entry =
    isWalltime && scenario !== 'cold'
      ? {
          executable: 'codspeed',
          args: [
            'exec-harness',
            '--warmup-time',
            '0s',
            '--max-rounds',
            '1',
            '--name',
            scenario === 'warm'
              ? 'Vue check (unchanged warm cache)'
              : 'Vue check (cross-project dependency edit)',
            '--',
            process.execPath,
            cli,
          ],
        }
      : { executable: process.execPath, args: [cli] };
  const child = await runLimina({
    args: [
      'check',
      '--profile',
      '--profile-output',
      path.join(folder, 'profiles'),
    ],
    cwd: work,
    entry,
    fixtureName: scenario,
    env: {
      ...childEnvironment,
      NODE_OPTIONS: '',
      NO_COLOR: '1',
      FORCE_COLOR: undefined,
      CI: process.env.CI,
    },
    inheritParentEnv: false,
    timeout: 120_000,
    onOutput: (chunk) => {
      writeSync(log, chunk);
    },
  });
  assert.ok(
    child.code === 0 && !child.timedOut,
    `CLI failed (${child.signal ?? child.code}); see ${path.join(folder, 'child.log')}`,
  );
}

function observe(work: string, folder: string, scenario: Scenario) {
  const profiles = path.join(folder, 'profiles');
  const reports = readdirSync(profiles).filter((file) =>
    file.endsWith('.json'),
  );
  assert.equal(reports.length, 1, 'expected one CLI profile');
  const report = path.join(folder, 'profile.json');
  renameSync(path.join(profiles, reports[0]), report);
  rmdirSync(profiles);
  const profile = JSON.parse(readFileSync(report, 'utf8')) as AnalysisProfile;
  return {
    ...measureProfile(profile, scenario),
    references: checkReferences(work, scenario === 'edited'),
  };
}

type Sample = ReturnType<typeof observe> & { elapsedMs: number };
type Samples = Record<Scenario, Sample[]>;

interface Arm {
  scenario: Scenario;
  folder: string;
  log?: number;
  observation?: ReturnType<typeof observe>;
}

async function runPairs(
  work: string,
  output: string,
  count: number,
  isWalltime: boolean,
): Promise<Samples> {
  const cache = path.join(work, '.limina');
  const seed = path.join(path.dirname(work), 'seed');
  const entry = path.join(work, 'packages/app/src/index.ts');
  const original = readFileSync(entry, 'utf8');
  // An integral second is exactly restorable on the unchanged arm.
  const originalTime = Math.floor(statSync(entry).mtimeMs / 1000);
  utimesSync(entry, originalTime, originalTime);
  const samples: Samples = { cold: [], warm: [], edited: [] };

  for (let pairIndex = 0; pairIndex < count; pairIndex++) {
    // Each async task is one fresh CLI invocation. An automatic warmup would consume its cache seed.
    const suite = new Bench({ time: 0, iterations: 1, throws: true });
    const order: readonly Scenario[] =
      pairIndex % 2 === 0 ? scenarios : ['cold', 'edited', 'warm'];
    const arms = order.map<Arm>((scenario) => ({
      scenario,
      folder: path.join(
        output,
        `${String(pairIndex).padStart(3, '0')}-${scenario}`,
      ),
    }));
    for (const arm of arms) {
      const { scenario, folder } = arm;
      suite.add(
        scenario,
        async () => {
          assert.ok(arm.log !== undefined);
          await invoke(work, folder, scenario, arm.log, isWalltime);
        },
        {
          beforeAll() {
            if (scenario !== 'cold')
              cpSync(seed, cache, {
                recursive: true,
                preserveTimestamps: true,
                verbatimSymlinks: true,
              });
            if (scenario === 'edited')
              writeFileSync(entry, original + directExport);
            mkdirSync(folder);
            arm.log = openSync(path.join(folder, 'child.log'), 'w');
          },
          afterAll() {
            assert.ok(arm.log !== undefined);
            closeSync(arm.log);
            delete arm.log;
            arm.observation = observe(work, folder, scenario);
            if (scenario === 'cold') renameSync(cache, seed);
            else rmSync(cache, { recursive: true });
            if (scenario !== 'edited') return;
            writeFileSync(entry, original);
            utimesSync(entry, originalTime, originalTime);
          },
        },
      );
    }
    try {
      await suite.run();
    } finally {
      // Keep successful earlier arms even when the next CLI or its oracle fails.
      for (const arm of arms) {
        const { scenario, folder } = arm;
        const result = suite.getTask(scenario)?.result;
        if (arm.log !== undefined) closeSync(arm.log);
        const checked = arm.observation;
        if (!checked || !result || result.error) continue;
        assert.equal(
          result.samples.length,
          1,
          'expected exactly one measured CLI invocation',
        );
        const row = { ...checked, elapsedMs: result.samples[0] };
        // In Walltime mode CodSpeed times the CLI. Tinybench also includes its launcher.
        writeJson(path.join(folder, 'sample.json'), isWalltime ? checked : row);
        samples[scenario].push(row);
      }
    }
    for (const scenario of scenarios) {
      assert.equal(
        samples[scenario].length,
        pairIndex + 1,
        `missing ${scenario} sample`,
      );
    }
    rmSync(seed, { recursive: true });
    process.stdout.write(`Vue incremental pair ${pairIndex + 1}/${count}\n`);
  }
  return samples;
}

function summary(samples: Samples) {
  const cases = Object.fromEntries(
    scenarios.map((scenario) => [
      scenario,
      Object.fromEntries(
        [...metrics, 'elapsedMs' as const].map((key) => [
          key,
          describe(samples[scenario].map((sample) => sample[key])),
        ]),
      ),
    ]),
  );
  const editedMinusWarmUs = Object.fromEntries(
    metrics.map((key) => [
      key,
      describe(
        samples.edited.map(
          (sample, index) => sample[key] - samples.warm[index][key],
        ),
      ),
    ]),
  );
  return { ...cases, editedMinusWarmUs };
}

async function main() {
  const { values } = parseArgs({
    options: {
      pairs: { type: 'string' },
      walltime: { type: 'boolean', default: false },
      output: { type: 'string', default: os.tmpdir() },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'Usage: pnpm run bench:vue-incremental [--pairs N | --walltime] [--output DIRECTORY]\n',
    );
    return;
  }
  if (values.walltime) {
    assert.ok(values.pairs === undefined, '--walltime measures one pair');
    assert.ok(
      process.env.CODSPEED_RUNNER_MODE === 'walltime' &&
        process.env.CODSPEED_PROFILE_FOLDER,
      '--walltime requires the CodSpeed Walltime runner',
    );
  }
  const pairs = values.pairs ?? (values.walltime ? '1' : '5');
  const count = Number(pairs);
  assert.ok(
    /^\+?\d+$/u.test(pairs) && Number.isSafeInteger(count) && count > 0,
    '--pairs must be a positive integer',
  );
  const output = physicalPath(path.resolve(values.output));
  const relative = path.relative(realpathSync(repo), output);
  assert.ok(
    relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative),
    'output must be outside the checkout',
  );
  const pin = pnpm(repo, ['config', 'get', 'nodeVersion']);
  assert.equal(
    process.versions.node,
    pin,
    `this benchmark uses repository Node ${pin}; found ${process.versions.node}`,
  );
  assert.ok(
    existsSync(cli),
    'build the distribution with pnpm run build first',
  );
  const identity = codeIdentity(repo, 'dist');
  mkdirSync(output, { recursive: true });
  const run = mkdtempSync(path.join(output, 'vue-incremental-'));
  process.stdout.write(`${run}\n`);
  const temporary = mkdtempSync(path.join(run, 'fixture-'));
  const work = path.join(temporary, 'workspace');
  try {
    mkdirSync(work);
    const tools = createFixture(work, repo);
    writeJson(path.join(run, 'environment.json'), {
      node: process.versions.node,
      platform: `${os.type()}-${os.release()}-${os.arch()}`,
      tools,
      codeHash: identity,
      pairs: count,
      ...(values.walltime && { instrument: 'codspeed-walltime' }),
    });
    const samples = await runPairs(work, run, count, values.walltime);
    assert.equal(
      codeIdentity(repo, 'dist'),
      identity,
      'built CLI changed during measurement',
    );
    if (values.walltime) return;
    const result = summary(samples);
    writeJson(path.join(run, 'summary.json'), result);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
await main();
