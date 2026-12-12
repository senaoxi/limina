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
  cliRepo,
  codeIdentity,
  describe,
  physicalPath,
  pnpm,
  writeJson,
} from '../cli-benchmark';
import {
  type GraphPrepareVerification,
  invokeBenchmarkLimina,
  observeCheckSnapshot,
  observeGraphPrepareArtifacts,
} from '../walltime-harness';
import { appEdits, createFixture } from './fixture';
import {
  checkGeneratedReferences,
  checkReferences,
  measureProfile,
  observeDefaultWarm,
  type Scenario,
} from './observation';

const repo = path.resolve(import.meta.dirname, '../../../..');
const distribution = path.join(cliRepo, 'packages/limina/dist');
const cli = path.join(distribution, 'bin/limina.js');
const restoredScenarios = ['warm', 'same-edge', 'edited'] as const;
const profiledScenarios = ['cold', ...restoredScenarios] as const;
const scenarios = [...profiledScenarios, 'warm-unprofiled'] as const;
type BenchmarkCase = (typeof scenarios)[number];
const walltimeCases = [
  'graph-prepare-cold',
  'graph-prepare-warm',
  'cold',
  'warm',
  'same-edge',
  'edited',
] as const;
type WalltimeCase = (typeof walltimeCases)[number];
const walltimeNames: Record<WalltimeCase, string> = {
  'graph-prepare-cold': 'Vue graph prepare (cold)',
  'graph-prepare-warm': 'Vue graph prepare (warm)',
  cold: 'Vue check (cold)',
  warm: 'Vue check (warm)',
  'same-edge': 'Vue check (existing project dependency edit)',
  edited: 'Vue check (cross-project dependency edit)',
};
const metrics = ['firstReceiptUs', 'appDependencyUs'] as const;

const childEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith('LIMINA_PROFILE'),
  ),
);

function createVueChildEnvironment(): NodeJS.ProcessEnv {
  return {
    ...childEnvironment,
    CI: process.env.CI ?? 'true',
    FORCE_COLOR: undefined,
    NO_COLOR: '1',
    NODE_OPTIONS: '',
  };
}

async function invokePaired(
  work: string,
  folder: string,
  scenario: BenchmarkCase,
  log: number,
) {
  const child = await runLimina({
    args:
      scenario === 'warm-unprofiled'
        ? ['check']
        : [
            'check',
            '--profile',
            '--profile-output',
            path.join(folder, 'profiles'),
          ],
    cwd: work,
    entry: { executable: process.execPath, args: [cli] },
    fixtureName: scenario,
    env: createVueChildEnvironment(),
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
  renameSync(path.join(profiles, reports[0]!), report);
  rmdirSync(profiles);
  const profile = JSON.parse(readFileSync(report, 'utf8')) as AnalysisProfile;
  return {
    ...measureProfile(profile, scenario),
    references: checkReferences(work, scenario),
  };
}

type Sample = ReturnType<typeof observe> & { elapsedMs: number };
type Samples = Record<Scenario, Sample[]> & { 'warm-unprofiled': number[] };

type Arm = {
  folder: string;
  log?: number;
} & (
  | { scenario: Scenario; observation?: ReturnType<typeof observe> }
  | {
      scenario: 'warm-unprofiled';
      observation?: ReturnType<typeof observeDefaultWarm>;
    }
);

async function runPairs(
  work: string,
  output: string,
  count: number,
): Promise<Samples> {
  const cache = path.join(work, '.limina');
  const seed = path.join(path.dirname(work), 'seed');
  const entry = path.join(work, 'packages/app/src/index.ts');
  const original = readFileSync(entry, 'utf8');
  // An integral second is exactly restorable on the unchanged arm.
  const originalTime = Math.floor(statSync(entry).mtimeMs / 1000);
  utimesSync(entry, originalTime, originalTime);
  const samples: Samples = {
    cold: [],
    warm: [],
    'same-edge': [],
    edited: [],
    'warm-unprofiled': [],
  };

  for (let pairIndex = 0; pairIndex < count; pairIndex++) {
    // Each async task is one fresh CLI invocation. An automatic warmup would consume its cache seed.
    const suite = new Bench({ time: 0, iterations: 1, throws: true });
    // Rotate the three restored arms, then reverse the next cycle to cover all six orders.
    const width = restoredScenarios.length;
    const offset = pairIndex % width;
    const restoredOrder = [
      ...restoredScenarios.slice(offset),
      ...restoredScenarios.slice(0, offset),
    ];
    if (Math.floor(pairIndex / width) % 2 === 1) restoredOrder.reverse();
    const order: BenchmarkCase[] = ['cold', ...restoredOrder];
    // Keep the two warm checks adjacent, alternating which one goes first.
    order.splice(
      order.indexOf('warm') + (pairIndex % 2 === 0 ? 1 : 0),
      0,
      'warm-unprofiled',
    );
    const arms = order.map<Arm>((scenario) => ({
      scenario,
      folder: path.join(
        output,
        `${String(pairIndex).padStart(3, '0')}-${scenario}`,
      ),
    }));
    for (const arm of arms) {
      const { scenario, folder } = arm;
      const edit =
        scenario === 'same-edge' || scenario === 'edited'
          ? appEdits[scenario]
          : undefined;
      suite.add(
        scenario,
        async () => {
          assert.ok(arm.log !== undefined);
          await invokePaired(work, folder, scenario, arm.log);
        },
        {
          beforeAll() {
            if (scenario !== 'cold')
              cpSync(seed, cache, {
                recursive: true,
                preserveTimestamps: true,
                verbatimSymlinks: true,
              });
            if (edit !== undefined) writeFileSync(entry, original + edit);
            mkdirSync(folder);
            arm.log = openSync(path.join(folder, 'child.log'), 'w');
          },
          afterAll() {
            assert.ok(arm.log !== undefined);
            closeSync(arm.log);
            delete arm.log;
            arm.observation =
              arm.scenario === 'warm-unprofiled'
                ? observeDefaultWarm(work, folder, seed)
                : observe(work, folder, arm.scenario);
            if (scenario === 'cold') renameSync(cache, seed);
            else rmSync(cache, { recursive: true });
            if (edit === undefined) return;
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
        if (!result || !arm.observation || result.error) continue;
        assert.equal(
          result.samples.length,
          1,
          'expected exactly one measured CLI invocation',
        );
        const elapsedMs = result.samples[0]!;
        writeJson(path.join(folder, 'sample.json'), {
          ...arm.observation,
          elapsedMs,
        });
        if (arm.scenario === 'warm-unprofiled')
          samples[arm.scenario].push(elapsedMs);
        else samples[arm.scenario].push({ ...arm.observation, elapsedMs });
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

interface WalltimeCaseResult {
  readonly caseId: WalltimeCase;
  readonly command: readonly string[];
  readonly elapsedMs: number;
  readonly name: string;
  readonly verification: Record<string, unknown>;
}

async function runWalltimeCases(
  work: string,
  output: string,
  options: { readonly dryRun: boolean; readonly isWalltime: boolean },
): Promise<WalltimeCaseResult[]> {
  const cache = path.join(work, '.limina');
  const seed = path.join(path.dirname(work), 'seed');
  const entry = path.join(work, 'packages/app/src/index.ts');
  const original = readFileSync(entry, 'utf8');
  const originalTime = Math.floor(statSync(entry).mtimeMs / 1000);
  utimesSync(entry, originalTime, originalTime);

  const results: WalltimeCaseResult[] = [];
  let graphPrepareSeed: GraphPrepareVerification | undefined;
  let coldCheckStartedAt: string | undefined;
  let coldCheckCacheRevision: string | undefined;

  try {
    for (const caseId of walltimeCases) {
      const name = walltimeNames[caseId];
      const folder = path.join(output, `000-${caseId}`);

      if (caseId === 'graph-prepare-cold' || caseId === 'graph-prepare-warm') {
        if (caseId === 'graph-prepare-cold' && !options.dryRun) {
          rmSync(cache, { force: true, recursive: true });
        }
        const timing = await invokeBenchmarkLimina({
          args: ['graph', 'prepare'],
          caseId,
          cli,
          dryRun: options.dryRun,
          env: createVueChildEnvironment(),
          fixtureRoot: work,
          folder,
          isWalltime: options.isWalltime,
          name,
          timeoutMs: 120_000,
        });
        const verification = options.dryRun
          ? { dryRun: true }
          : {
              ...observeGraphPrepareArtifacts(
                work,
                caseId === 'graph-prepare-warm' ? graphPrepareSeed : undefined,
              ),
              profiled: false,
              references: checkGeneratedReferences(work, 'cold'),
            };
        if (caseId === 'graph-prepare-cold' && !options.dryRun) {
          graphPrepareSeed =
            verification as unknown as GraphPrepareVerification;
        }
        if (!options.dryRun) {
          writeJson(path.join(folder, 'sample.json'), {
            ...verification,
            ...(!options.isWalltime && { elapsedMs: timing.elapsedMs }),
          });
        }
        results.push({ caseId, name, ...timing, verification });
        continue;
      }

      if (caseId === 'cold') {
        if (!options.dryRun) {
          rmSync(cache, { force: true, recursive: true });
        }
        const timing = await invokeBenchmarkLimina({
          args: ['check'],
          caseId,
          cli,
          dryRun: options.dryRun,
          env: createVueChildEnvironment(),
          fixtureRoot: work,
          folder,
          isWalltime: options.isWalltime,
          name,
          timeoutMs: 120_000,
        });
        const verification = options.dryRun
          ? { dryRun: true }
          : {
              ...observeCheckSnapshot(work, { requireAnalysisCache: true }),
              profiled: false,
              references: checkReferences(work, 'cold'),
            };
        if (!options.dryRun) {
          coldCheckStartedAt = (verification as { startedAt: string })
            .startedAt;
          coldCheckCacheRevision = (verification as { cacheRevision: string })
            .cacheRevision;
          writeJson(path.join(folder, 'sample.json'), {
            ...verification,
            ...(!options.isWalltime && { elapsedMs: timing.elapsedMs }),
          });
          rmSync(seed, { force: true, recursive: true });
          renameSync(cache, seed);
        }
        results.push({ caseId, name, ...timing, verification });
        continue;
      }

      const edit =
        caseId === 'same-edge' || caseId === 'edited'
          ? appEdits[caseId]
          : undefined;
      if (!options.dryRun) {
        rmSync(cache, { force: true, recursive: true });
        cpSync(seed, cache, {
          preserveTimestamps: true,
          recursive: true,
          verbatimSymlinks: true,
        });
        if (edit !== undefined) writeFileSync(entry, original + edit);
      }

      try {
        const timing = await invokeBenchmarkLimina({
          args: ['check'],
          caseId,
          cli,
          dryRun: options.dryRun,
          env: createVueChildEnvironment(),
          fixtureRoot: work,
          folder,
          isWalltime: options.isWalltime,
          name,
          timeoutMs: 120_000,
        });
        let verification: Record<string, unknown>;
        if (options.dryRun) {
          verification = { dryRun: true };
        } else if (caseId === 'warm') {
          const snapshot = observeCheckSnapshot(work, {
            expectedCacheRevision: coldCheckCacheRevision,
            previousStartedAt: coldCheckStartedAt,
            requireAnalysisCache: true,
          });
          const warmDefault = observeDefaultWarm(work, folder, seed);
          verification = { ...snapshot, ...warmDefault };
        } else {
          const snapshot = observeCheckSnapshot(work, {
            previousStartedAt: coldCheckStartedAt,
            requireAnalysisCache: true,
          });
          assert.notEqual(
            snapshot.cacheRevision,
            coldCheckCacheRevision,
            `${caseId} edit unexpectedly preserved the pre-edit cache revision`,
          );
          verification = {
            ...snapshot,
            profiled: false,
            references: checkReferences(work, caseId),
          };
        }
        if (!options.dryRun) {
          writeJson(path.join(folder, 'sample.json'), {
            ...verification,
            ...(!options.isWalltime && { elapsedMs: timing.elapsedMs }),
          });
        }
        results.push({ caseId, name, ...timing, verification });
      } finally {
        if (!options.dryRun) {
          rmSync(cache, { force: true, recursive: true });
          if (edit !== undefined) {
            writeFileSync(entry, original);
            utimesSync(entry, originalTime, originalTime);
          }
        }
      }
    }
  } finally {
    rmSync(seed, { force: true, recursive: true });
  }

  return results;
}

function summary(samples: Samples) {
  const cases = Object.fromEntries(
    profiledScenarios.map((scenario) => [
      scenario,
      Object.fromEntries(
        [...metrics, 'elapsedMs' as const].map((key) => [
          key,
          describe(samples[scenario].map((sample) => sample[key])),
        ]),
      ),
    ]),
  );
  type Restored = (typeof restoredScenarios)[number];
  function pairedDifference(after: Restored, before: Restored) {
    return Object.fromEntries(
      metrics.map((key) => [
        key,
        describe(
          samples[after].map(
            (sample, index) => sample[key] - samples[before][index]![key],
          ),
        ),
      ]),
    );
  }
  return {
    ...cases,
    'warm-unprofiled': { elapsedMs: describe(samples['warm-unprofiled']) },
    editedMinusWarmUs: pairedDifference('edited', 'warm'),
    sameEdgeMinusWarmUs: pairedDifference('same-edge', 'warm'),
    editedMinusSameEdgeUs: pairedDifference('edited', 'same-edge'),
  };
}

async function main() {
  const rawArguments = process.argv.slice(2);
  const { values } = parseArgs({
    args: rawArguments[0] === '--' ? rawArguments.slice(1) : rawArguments,
    options: {
      'allow-node-mismatch': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      pairs: { type: 'string' },
      walltime: { type: 'boolean', default: false },
      'local-walltime': { type: 'boolean', default: false },
      output: { type: 'string', default: os.tmpdir() },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'Usage: pnpm run bench:vue-incremental [--pairs N | --walltime | --local-walltime] [--output DIRECTORY] [--dry-run] [--allow-node-mismatch]\n',
    );
    return;
  }
  const isUnprofiled = values.walltime || values['local-walltime'];
  assert.ok(
    !(values.walltime && values['local-walltime']),
    'choose one walltime instrument',
  );
  if (isUnprofiled) {
    assert.ok(values.pairs === undefined, 'walltime measures one suite');
    if (values.walltime && !values['dry-run']) {
      assert.ok(
        process.env.CODSPEED_RUNNER_MODE === 'walltime' &&
          process.env.CODSPEED_PROFILE_FOLDER,
        '--walltime requires the CodSpeed Walltime runner',
      );
    }
  }
  const pairs = values.pairs ?? (isUnprofiled ? '1' : '5');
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
  if (!values['allow-node-mismatch'] && !values['dry-run']) {
    assert.equal(
      process.versions.node,
      pin,
      `this benchmark uses repository Node ${pin}; found ${process.versions.node}`,
    );
  }
  assert.ok(
    existsSync(cli),
    'build the distribution with pnpm run build first',
  );
  const identity = codeIdentity(cliRepo, 'dist');
  mkdirSync(output, { recursive: true });
  const run = mkdtempSync(path.join(output, 'vue-incremental-'));
  process.stdout.write(`${run}\n`);
  const temporary = mkdtempSync(path.join(run, 'fixture-'));
  const work = path.join(temporary, 'workspace');
  try {
    mkdirSync(work);
    const tools = createFixture(work, repo);
    const environment = {
      node: process.versions.node,
      platform: `${os.type()}-${os.release()}-${os.arch()}`,
      tools,
      codeHash: identity,
      pairs: count,
      ...(isUnprofiled && {
        instrument: values.walltime ? 'codspeed-walltime' : 'local-walltime',
      }),
    };
    writeJson(path.join(run, 'environment.json'), environment);
    if (isUnprofiled) {
      const cases = await runWalltimeCases(work, run, {
        dryRun: values['dry-run'],
        isWalltime: values.walltime,
      });
      assert.equal(
        codeIdentity(cliRepo, 'dist'),
        identity,
        'built CLI changed during measurement',
      );
      const result = {
        cases,
        environment,
        recordedAt: new Date().toISOString(),
      };
      writeJson(path.join(run, 'summary.json'), result);
      return;
    }
    const samples = await runPairs(work, run, count);
    assert.equal(
      codeIdentity(cliRepo, 'dist'),
      identity,
      'built CLI changed during measurement',
    );
    const result = summary(samples);
    writeJson(path.join(run, 'summary.json'), result);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
await main();
