import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { AnalysisProfile } from '../../src/application/analysis/observability';
import type { CheckIssueSnapshot } from '../../src/check-reporting/snapshot/types';
import { firstPreparation } from '../cli-benchmark';
import { appEdits } from './fixture';

export type Scenario = 'cold' | 'warm' | keyof typeof appEdits;

function appDeclaration(cache: string) {
  return readFileSync(
    path.join(
      cache,
      'dts/checkers/vue-tsc/packages/app/tsconfig.json/index.d.ts',
    ),
    'utf8',
  );
}

export function observeDefaultWarm(work: string, folder: string, seed: string) {
  const cache = path.join(work, '.limina');
  for (const root of [cache, folder]) {
    const profiles = path.join(root, 'profiles');
    assert.ok(
      !existsSync(profiles) ||
        readdirSync(profiles).every((file) => !file.endsWith('.json')),
      'default warm check unexpectedly produced a profile',
    );
  }
  const readReport = (root: string) =>
    JSON.parse(
      readFileSync(path.join(root, 'check/last-run.json'), 'utf8'),
    ) as CheckIssueSnapshot;
  const snapshot = readReport(cache);
  assert.ok(
    snapshot.status === 'completed' &&
      snapshot.run?.result === 'passed' &&
      snapshot.run.command === 'limina check' &&
      snapshot.run.pipeline === 'default',
    'expected a successful default check',
  );
  assert.ok(
    snapshot.run.startedAt &&
      snapshot.run.startedAt !== readReport(seed).run?.startedAt,
    'default warm check retained the seed report',
  );
  assert.equal(
    appDeclaration(cache),
    appDeclaration(seed),
    'default warm check changed the app declaration',
  );
  return { profiled: false, ...observeCheckArtifacts(work, 'warm') };
}

export function measureProfile(profile: AnalysisProfile, scenario: Scenario) {
  assert.equal(profile.schemaVersion, 2);
  assert.equal(profile.runtime.entry, 'distribution');
  assert.equal(profile.invocation.result, 'passed');
  const complete = profile.graphs.filter(
    (graph) => graph.purpose === 'complete' && graph.receipt,
  );
  assert.equal(complete.length, 1, 'expected one committed complete graph');
  const [graph] = complete;
  assert.ok(
    graph.receipt &&
      graph.applied &&
      (graph.source === 'computed' || graph.source === 'restored'),
  );
  const firstReceiptUs = graph.receipt.atUs;
  assert.equal(
    firstReceiptUs,
    profile.summary.firstCompleteReceiptCommittedUs,
    'incorrect receipt time',
  );
  const prepared = profile.summary.firstCompleteGraphPrepared;
  assert.ok(prepared);
  assert.deepEqual(
    prepared,
    firstPreparation(profile),
    'incorrect first preparation',
  );
  assert.ok(
    Number.isSafeInteger(firstReceiptUs) &&
      Number.isSafeInteger(prepared.atUs) &&
      Number.isSafeInteger(graph.applied.atUs) &&
      prepared.atUs >= 0 &&
      prepared.atUs <= firstReceiptUs &&
      graph.applied.atUs >= 0 &&
      graph.applied.atUs <= firstReceiptUs &&
      firstReceiptUs <= profile.invocation.commandInvocationUs,
  );

  const mode = profile.summary.graphModes.find(
    (row) => row.graph === graph.id,
  )?.mode;
  assert.equal(
    mode,
    scenario === 'warm' || scenario === 'cold' ? scenario : 'incremental',
    'unexpected cache mode',
  );
  const sources = profile.projects.filter(
    (project) => project.role === 'source',
  );
  const rows = new Map(
    profile.summary.projectRows.map((row) => [row.project, row.state]),
  );
  const projectStates = Object.fromEntries(
    sources.map((project) => [project.path, rows.get(project.id)]),
  );
  const restored =
    graph.source === 'restored' ? 'covered-by-graph' : 'restored';
  const upstream = scenario === 'cold' ? 'rebuilt' : restored;
  assert.deepEqual(
    projectStates,
    {
      'packages/app/tsconfig.json': scenario === 'warm' ? restored : 'rebuilt',
      'packages/core/tsconfig.json': upstream,
      'packages/shared/tsconfig.json': upstream,
    },
    'unexpected project reuse',
  );
  const apps = sources.filter(
    (project) => project.path === 'packages/app/tsconfig.json',
  );
  assert.equal(apps.length, 1);
  const spans = profile.work.filter(
    (work) =>
      work.op === 'locked-project-dependencies' &&
      work.scope.length === 2 &&
      work.scope[0] === 'project' &&
      work.scope[1] === apps[0].id &&
      work.time &&
      work.time[0] < firstReceiptUs,
  );
  let appDependencyUs = 0;
  if (scenario !== 'warm' || spans.length > 0 || graph.source !== 'restored') {
    assert.equal(
      spans.length,
      1,
      'expected a single app dependency collection before the receipt',
    );
    const [span] = spans;
    assert.ok(span.end === 'performed');
    const [start, end] = span.time;
    assert.ok(
      Number.isSafeInteger(start) &&
        Number.isSafeInteger(end) &&
        start >= 0 &&
        start <= end &&
        end <= firstReceiptUs,
    );
    appDependencyUs = end - start;
  }
  return { firstReceiptUs, appDependencyUs, projectStates };
}

export function checkGeneratedReferences(work: string, scenario: Scenario) {
  const root = path.join(work, '.limina');
  const directory = path.join(root, 'tsconfig');
  const configs = readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((file) => path.basename(file) === 'tsconfig.dts.json')
    .map((file) => path.join(directory, file));
  assert.equal(configs.length, 3, 'expected three generated project configs');
  const owners = new Map(
    configs.map((file) => [
      realpathSync(file),
      path.basename(path.dirname(file)),
    ]),
  );
  const references = Object.fromEntries(
    configs.map((file) => {
      const config = JSON.parse(readFileSync(file, 'utf8')) as {
        references?: { path: string }[];
      };
      const targets = (config.references ?? []).map((reference) => {
        const target = realpathSync(
          path.resolve(path.dirname(file), reference.path),
        );
        const owner = owners.get(target);
        assert.ok(owner, `unknown generated reference: ${target}`);
        return owner;
      });
      return [
        owners.get(realpathSync(file)),
        targets.sort((a, b) => a.localeCompare(b)),
      ];
    }),
  );
  assert.deepEqual(
    references,
    {
      app: scenario === 'edited' ? ['core', 'shared'] : ['shared'],
      core: [],
      shared: ['core'],
    },
    'unexpected generated references',
  );
  return references;
}

export function observeCheckArtifacts(work: string, scenario: Scenario) {
  const root = path.join(work, '.limina');
  const references = checkGeneratedReferences(work, scenario);
  const observedExports = appDeclaration(root)
    .split(/\r?\n/u)
    .filter((line) => /\b(?:directShared|directCore)\b/u.test(line));
  assert.deepEqual(
    observedExports,
    scenario === 'cold' || scenario === 'warm'
      ? []
      : [appEdits[scenario].trimEnd()],
    'unexpected generated app declaration',
  );
  return { references, declarationExports: observedExports };
}
