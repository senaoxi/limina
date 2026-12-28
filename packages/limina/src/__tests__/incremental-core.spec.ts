import type { GeneratedDependencyEdge } from '#core/build-graph/runner';
import { AnalysisInputDriftError } from '#utils/analysis-input-drift';
import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import {
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import {
  type BatchChanges,
  ProjectBatch,
  traceProjectEdges,
} from '../core/analysis-cache/project-batch';
import { collectCheckerDependencyFacts } from '../core/build-graph/checker-ownership-dependency-facts';
import { discoverCheckerOwnership } from '../core/build-graph/checker-ownership-discovery';
import { nativeCompilerPathPolicy } from '../core/typescript-semantic/compiler-path-key';
import { LiminaPreflightManager } from '../preflight';
import { coreTraceEvent } from '../profiling/incremental-core';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const empty = { files: [], contentOnly: false, overflow: false };

async function createCoreFixture() {
  const fixture = await createSemanticRepairFixture({
    'package.json': '{"name":"trace","private":true}',
    'limina.config.mjs': 'export default {};',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { module: 'NodeNext', types: [], noLib: true },
      files: ['EntryFile.ts'],
    }),
    'EntryFile.ts': 'export const value = 1;',
  });
  onTestFinished(fixture.cleanup);
  const config = withFixtureGovernanceRoot({
    rootDir: fixture.root,
    configPath: fixture.path('limina.config.mjs'),
    regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
  });
  const preflight = new LiminaPreflightManager({
    config,
    analysisCache: false,
  });
  onTestFinished(() => preflight.dispose());
  const path = fixture.path('tsconfig.json');
  const trace = new IncrementalTrace(randomUUID(), fixture.root);
  const discovery = await discoverCheckerOwnership({
    config,
    activatedRegions: await preflight.ensureWorkspacePathIndex(),
    workspaceSourceConfigPaths: [path],
  });
  return { config, fixture, preflight, path, trace, discovery };
}

it('distinguishes planned reuse, late collection and the inputs that schedule a project', async () => {
  const { fixture, preflight, path, trace, discovery } =
    await createCoreFixture();
  const initial = new ProjectBatch(undefined, empty);
  const graph = await runWithIncrementalTrace(trace, () =>
    initial.run(() => preflight.ensureProducerBuildPlan()),
  );
  const seed = initial.finish(undefined, graph);
  expect(trace.drain().events.map((row) => row.event)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'core-select', decision: 'pending' }),
      expect.objectContaining({ kind: 'core-collect', outcome: 'completed' }),
      expect.objectContaining({
        kind: 'reference-facts',
        origin: 'new-context',
        outcome: 'completed',
      }),
    ]),
  );
  const key = nativeCompilerPathPolicy().key;
  const lookup = fixture.path('Candidate.ts');
  const read = fixture.path('Ambient.d.ts');
  // Exercise the planner with separate lookup and non-root content receipts.
  const prior = {
    ...seed.projects.get(path)!,
    complete: true,
    paths: new Set([key(lookup)]),
    reads: new Set([key(read)]),
  };
  const previous = {
    ...seed,
    projects: new Map([
      [path, prior],
      [fixture.path('removed.json'), prior],
    ]),
  };
  function run(changes: Partial<BatchChanges> = {}, shouldCollect = false) {
    return runWithIncrementalTrace(trace, () => {
      const batch = new ProjectBatch(previous, { ...empty, ...changes });
      batch.plan(discovery);
      if (shouldCollect) batch.collected(path);
      batch.finish(undefined, graph);
      return trace
        .drain()
        .events.map(({ event }) => coreTraceEvent.parse(event));
    });
  }
  expect(run()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'project-result',
        config: 'removed.json',
        action: 'removed',
        sameSnapshot: false,
      }),
      expect.objectContaining({
        kind: 'project-result',
        config: 'tsconfig.json',
        action: 'reused',
        sameSnapshot: true,
      }),
    ]),
  );
  expect(run({}, true)).toContainEqual(
    expect.objectContaining({
      kind: 'project-result',
      config: 'tsconfig.json',
      planned: 'reused',
      action: 'incremental',
      sameSnapshot: false,
    }),
  );
  const aliases = [fixture.path('Other.ts'), fixture.path('other.ts')];
  const hasSameKey = key(aliases[0]!) === key(aliases[1]!);
  const lookups = run({ files: [...aliases, lookup] });
  const candidates = hasSameKey ? 2 : 3;
  expect(lookups.find((event) => event.kind === 'project-probes')).toEqual({
    kind: 'project-probes',
    discovery: 1,
    candidates,
    inputIndices: hasSameKey ? [0, 2] : undefined,
    ownership: [],
  });
  const lookupPlan = lookups.find(
    (event) =>
      event.kind === 'project-plan' && event.config === 'tsconfig.json',
  );
  expect(lookupPlan).toMatchObject({
    lookup: { candidates, checked: candidates },
    evidence: [{ reason: 'lookup', path: 'Candidate.ts' }],
  });
  for (const [file, reason] of [
    ['EntryFile.ts', 'root-changed'],
    ['Ambient.d.ts', 'prior-read'],
  ] as const)
    expect(run({ files: [fixture.path(file)] })).toContainEqual(
      expect.objectContaining({
        kind: 'project-plan',
        evidence: [{ reason, path: file }],
      }),
    );
  for (const [changes, reason] of [
    [{ files: [lookup] }, 'lookup'],
    [{ files: [read] }, 'prior-read'],
    [{ files: [fixture.path('EntryFile.ts')] }, 'root-changed'],
    [{ directories: [fixture.root] }, 'directory'],
    [{ overflow: true }, 'overflow'],
  ] as const) {
    expect(run(changes)).toContainEqual(
      expect.objectContaining({
        kind: 'project-plan',
        config: 'tsconfig.json',
        reasons: [reason],
      }),
    );
  }
});

it('distinguishes a returned collection failure from thrown input drift', async () => {
  const { config, preflight, path, trace, discovery } =
    await createCoreFixture();
  const fail = (error: Error) =>
    runWithIncrementalTrace(trace, () =>
      new ProjectBatch(undefined, empty).run(() =>
        collectCheckerDependencyFacts({
          config,
          discovery: {
            ...discovery,
            preparationFailures: new Map([[path, error]]),
          },
          importAnalysis: preflight.importAnalysis,
        }),
      ),
    );
  await fail(new Error('sensitive detail'));
  const failed = trace.drain();
  expect(failed.events.map((row) => row.event)).toContainEqual(
    expect.objectContaining({ kind: 'core-collect', outcome: 'failed' }),
  );
  expect(JSON.stringify(failed)).not.toContain('sensitive detail');
  const drift = new AnalysisInputDriftError(path);
  await expect(fail(drift)).rejects.toBe(drift);
  expect(trace.drain().events.map((row) => row.event)).toContainEqual(
    expect.objectContaining({ kind: 'core-collect', outcome: 'drift' }),
  );
});

it('compares project relations only across comparable graphs and bounds edge details', () => {
  const trace = new IncrementalTrace(randomUUID(), process.cwd());
  const path = createFixturePathResolver(process.cwd());
  const edge = (target: string): GeneratedDependencyEdge => ({
    kind: 'declaration-provider',
    fromConfigPath: path('app/tsconfig.json'),
    toConfigPath: path(target),
    fromChecker: 'tsc',
    toChecker: 'tsc',
    cacheReuse: 'reusable',
    file: path('entry.ts'),
    resolvedFilePath: path('lib/index.ts'),
    importedSpecifier: 'private-specifier',
  });
  const app = edge('lib/tsconfig.json');
  const graph = { purpose: 'complete' as const, dependencyEdges: [app] };
  runWithIncrementalTrace(trace, () => {
    traceProjectEdges(undefined, graph);
    traceProjectEdges({ ...graph, purpose: 'source' }, graph);
    traceProjectEdges(graph, {
      ...graph,
      dependencyEdges: [app, { ...app, file: path('other.ts') }],
    });
    traceProjectEdges(graph, {
      ...graph,
      dependencyEdges: Array.from({ length: 257 }, (_, index) =>
        edge(`next/${index}.json`),
      ),
    });
  });
  const stream = trace.drain();
  const events = stream.events.map((row) => coreTraceEvent.parse(row.event));
  expect(events.slice(0, 2)).toEqual(
    Array.from({ length: 2 }, () => ({
      kind: 'project-edges',
      purpose: 'complete',
      baseline: 'unavailable',
      total: 1,
    })),
  );
  expect(events[2]).toMatchObject({
    baseline: 'available',
    total: 1,
    added: 0,
    removed: 0,
    changes: [],
  });
  expect(events[3]).toMatchObject({
    baseline: 'available',
    total: 257,
    added: 257,
    removed: 1,
  });
  expect(events[3]).toHaveProperty('changes.length', 256);
  expect(stream.omitted).toBeGreaterThan(0);
  expect(JSON.stringify(stream)).not.toContain('private-specifier');
});
