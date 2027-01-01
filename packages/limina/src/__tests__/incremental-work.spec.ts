import { createImportAnalysisContext } from '#core/import-analysis/runner';
import {
  collectRuntimeProjectDependencies,
  createProjectDependencyCaches,
} from '#core/project-dependencies/runner';
import { readAnalysisInput } from '#utils/analysis-input';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import ts from 'typescript';
import { expect, it, onTestFinished } from 'vitest';
import {
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import {
  EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import { CoreFactSession } from '../core/facts/session';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic';
import { workspacePackageDirectories } from '../core/workspace/package-discovery';
import {
  areExecutionStampsCurrent,
  captureStamps,
} from '../daemon/governance-data';
import { LiminaPreflightManager } from '../preflight';
import { incrementalReport } from '../profiling/incremental-report';
import { isWorkTraceEvent } from '../profiling/incremental-work';
import { ExecutionInputCoordinator } from '../typecheck/admission/input-coordinator';
import { createCheckerTarget } from '../typecheck/targets';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

async function workspace(files: Record<string, string>) {
  const fixture = await createSemanticRepairFixture(files);
  onTestFinished(fixture.cleanup);
  const trace = new IncrementalTrace(randomUUID(), fixture.root);
  const config = withFixtureGovernanceRoot({
    rootDir: fixture.path(),
    configPath: fixture.path('limina.config.mjs'),
    cache: false,
  });
  return { ...fixture, config, trace };
}

it('distinguishes truncated work, a fresh empty interval and a legacy trace', async () => {
  const trace = new IncrementalTrace(randomUUID(), process.cwd());
  const phase = {
    kind: 'analysis-phase',
    phase: 'workspace',
    durationUs: 0,
  } as const;
  for (let index = 0; index < 32_768; index++) trace.emit(phase);
  await runWithIncrementalTrace(trace, () => new EpochInputs().assertStable());
  const full = trace.drain();
  expect(full.omitted).toBe(1);
  expect(full.events.some(({ event }) => isWorkTraceEvent(event))).toBe(false);
  expect(full.workCounts?.['epoch-validation']).toBe(1);

  const next = incrementalReport.parse(trace.report());
  const { workCounts, ...legacy } = next.local;
  expect(workCounts?.['epoch-validation']).toBe(0);
  const priorCounts = {
    'runtime-collection': 0,
    'epoch-validation': 0,
    'checkpoint-validation': 0,
    'workspace-discovery': 0,
    'managed-writes': 0,
  };
  expect(
    incrementalReport.parse({
      ...next,
      local: { ...legacy, workCounts: priorCounts },
    }).local.workCounts,
  ).toEqual({
    ...priorCounts,
    'command-inputs': 0,
    'execution-input-list': 0,
    'knip-probe-capture': 0,
    'knip-probe-check': 0,
  });
  expect(
    incrementalReport.parse({ ...next, local: legacy }).local.workCounts,
  ).toBeUndefined();
  expect(
    incrementalReport.safeParse({
      ...next,
      local: { ...legacy, workCounts: { 'epoch-validation': 0 } },
    }).success,
  ).toBe(false);
});

it('counts new evidence for both resolved and missing imports on a preparation hit', async () => {
  const { path, trace } = await workspace({
    'index.ts': "import './value.js'; import './missing.js';",
    'value.ts': 'export const value = 1;',
  });
  const fileNames = [path('index.ts'), path('value.ts')];
  const importAnalysis = createImportAnalysisContext();
  onTestFinished(() => importAnalysis.dispose?.());
  const request = {
    context: {
      compilerOptions: {
        module: ts.ModuleKind.NodeNext,
        noLib: true,
        types: [],
      },
      configPath: path('tsconfig.json'),
      resolverConfigPath: path('tsconfig.json'),
      extensions: [],
      fileNames,
      generation: 1,
      packageRootByFileName: new Map(fileNames.map((file) => [file, path()])),
      packageRootDir: path(),
      references: [],
      semanticAuthority: {
        kind: 'locked',
        family: 'typescript',
        source: 'explicit',
      } as const,
      workspaceSourceBoundary: createWorkspaceSourceBoundary(fileNames),
    },
    importAnalysis,
  };
  const caches = createProjectDependencyCaches();
  const session = new CoreFactSession(caches);
  runWithIncrementalTrace(
    trace,
    () => {
      const first = session.prepareRuntimeProjectDependencies(request);
      expect(first.dependencies).toHaveLength(1);
      expect(first.observations).toMatchObject([{ kind: 'missing' }]);
      expect(session.prepareRuntimeProjectDependencies(request)).toEqual(first);
      const second = new CoreFactSession(caches);
      expect(second.prepareRuntimeProjectDependencies(request)).toEqual(first);
    },
    4,
  );
  const { local } = incrementalReport.parse(trace.report());
  const rows = local.events.filter(
    ({ event }) => event.kind === 'runtime-collection',
  );
  expect(rows.map(({ event }) => event)).toMatchObject([
    {
      config: 'tsconfig.json',
      hit: false,
      fileSlots: 2,
      preparationHits: 0,
      preparationMisses: 2,
      directEvidence: 2,
      dependencies: 1,
      outcome: 'completed',
    },
    {
      hit: true,
      fileSlots: 0,
      preparationHits: 0,
      preparationMisses: 0,
      directEvidence: 0,
      dependencies: 1,
    },
    {
      hit: false,
      fileSlots: 2,
      preparationHits: 2,
      preparationMisses: 0,
      directEvidence: 2,
      dependencies: 1,
    },
  ]);
  expect(rows.every(({ batch }) => batch === 4)).toBe(true);
  expect(local.workCounts?.['runtime-collection']).toBe(3);
  expect(JSON.stringify(local)).not.toContain('missing.js');

  const runtimeFileNames = [...fileNames];
  const failure = new Error('interrupted input enumeration');
  // An indexed getter would fail during resolver identity construction,
  // before the collector attempts any file. Interrupt the scan itself.
  Object.defineProperty(runtimeFileNames, Symbol.iterator, {
    value: function* interrupted() {
      yield fileNames[0]!;
      throw failure;
    },
  });
  expect(() =>
    runWithIncrementalTrace(trace, () =>
      collectRuntimeProjectDependencies({ ...request, runtimeFileNames }),
    ),
  ).toThrow(failure);
  expect(trace.drain().events.map((row) => row.event)).toContainEqual(
    expect.objectContaining({
      kind: 'runtime-collection',
      outcome: 'failed',
      fileSlots: 1,
    }),
  );
});

it('separates epoch reuse, same-observation hits and failed or managed validation across drains', async () => {
  const { path, trace } = await workspace({ 'a.ts': '1', 'b.ts': '2' });
  const first = new EpochInputs();
  let reads = 0;
  const observe = (file: string) =>
    first.run(() =>
      readAnalysisInput(file, () => {
        reads++;
        return readFileSync(file, 'utf8');
      }),
    );
  observe(path('a.ts'));
  const copy = new EpochInputs();
  copy.append(first);
  copy.compact();
  const replay = new EpochInputReplay();
  await runWithIncrementalTrace(trace, async () => {
    await first.assertStable(undefined, replay);
    await first.assertStable(undefined, replay);
    await copy.assertStable(undefined, replay);
    observe(path('b.ts'));
    await first.assertStable(undefined, replay);
  });
  expect(reads).toBe(4);
  const events = incrementalReport
    .parse(trace.report())
    .local.events.map(({ event }) => event)
    .filter((event) => event.kind === 'epoch-validation');
  const seed = events[0]!;
  expect(events).toMatchObject([
    { entries: 1, visited: 1, hits: 0, outcome: 'stable' },
    {
      epoch: seed.epoch,
      replay: seed.replay,
      revision: seed.revision,
      visited: 0,
      hits: 0,
      outcome: 'reused',
    },
    { replay: seed.replay, entries: 1, visited: 1, hits: 1, outcome: 'stable' },
    {
      epoch: seed.epoch,
      replay: seed.replay,
      entries: 2,
      visited: 2,
      hits: 1,
      outcome: 'stable',
    },
  ]);
  expect(events[2]!.epoch).not.toBe(seed.epoch);
  expect(events[3]!.revision).toBeGreaterThan(seed.revision);
  await writeFile(path('a.ts'), 'changed');
  await runWithIncrementalTrace(trace, async () => {
    const next = new EpochInputReplay();
    await first.assertStable(new Set([path('a.ts')]), next);
    await expect(first.assertStable(undefined, next)).rejects.toThrow(
      AnalysisInputDriftError,
    );
  });
  const after = trace.drain();
  expect(after.workCounts?.['epoch-validation']).toBe(2);
  const checks = after.events
    .map(({ event }) => event)
    .filter((event) => event.kind === 'epoch-validation');
  expect(checks[0]!.replay).not.toBe(seed.replay);
  expect(checks).toMatchObject([
    {
      epoch: seed.epoch,
      replay: checks[1]!.replay,
      visited: 2,
      outcome: 'managed',
    },
    { epoch: seed.epoch, entries: 2, visited: 1, hits: 0, outcome: 'failed' },
  ]);
  expect(JSON.stringify(after)).not.toContain(path());
});

it('counts actual stamp visits and workspace candidates before manifest filtering', async () => {
  const { path, config, trace } = await workspace({
    'package.json': '{"private":true}',
    'pnpm-workspace.yaml': 'packages: ["packages/*"]',
    'packages/a/package.json': '{}',
    'packages/b/index.ts': '',
    'packages/c/index.ts': '',
  });
  const files = [path('packages/b/index.ts'), path('packages/c/index.ts')];
  const stamps = captureStamps(files);
  expect(areExecutionStampsCurrent(stamps)).toBe(true);
  await runWithIncrementalTrace(trace, async () => {
    expect(await workspacePackageDirectories(config)).toEqual(
      new Set([path(), path('packages/a')]),
    );
    expect(areExecutionStampsCurrent(stamps)).toBe(true);
    await writeFile(files[0]!, 'changed');
    expect(areExecutionStampsCurrent(stamps)).toBe(false);
  });
  const { local } = incrementalReport.parse(trace.report());
  expect(
    local.events.map(({ event }) => event).filter(isWorkTraceEvent),
  ).toMatchObject([
    {
      kind: 'workspace-discovery',
      candidates: 3,
      members: 2,
      outcome: 'completed',
    },
    { kind: 'checkpoint-validation', stamps: 2, visited: 2, hit: true },
    { kind: 'checkpoint-validation', stamps: 2, visited: 1, hit: false },
  ]);
});

it('records only the admitted output receipts, including when the writer fails after writing', async () => {
  const { config, path, trace } = await workspace({
    'package.json': '{"name":"writer","private":true}',
    'limina.config.mjs': 'export default {};',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { module: 'NodeNext', noLib: true, types: [] },
      files: ['entry.ts'],
    }),
    'entry.ts': 'export const value = 1;',
  });
  const preflight = new LiminaPreflightManager({ config });
  onTestFinished(() => preflight.dispose());
  const { graph } = await preflight.ensureGeneratedArtifactsMaterialized();
  const sourceConfigPath = path('tsconfig.json');
  const target = createCheckerTarget({
    checker: graph.checkers.find((checker) => checker.name === 'tsc')!,
    configPath: graph.sourceToBuild.get('tsc')!.get(sourceConfigPath)!.path,
    executionKind: 'build',
    projectRootDir: path(),
    sourceConfigPath,
  });
  const coordinator = new ExecutionInputCoordinator(preflight, graph);
  const failure = new Error('writer failed');
  const output = path('out.d.ts');
  await expect(
    runWithIncrementalTrace(trace, () =>
      coordinator.withManagedWrites(
        target,
        new Set([output, path('entry.ts')]),
        async (recordWrites) => {
          await writeFile(output, 'export declare const value = 1;');
          recordWrites();
          throw failure;
        },
      ),
    ),
  ).rejects.toBe(failure);
  const { local } = incrementalReport.parse(trace.report());
  expect(
    local.events
      .map(({ event }) => event)
      .filter((event) => event.kind === 'managed-writes'),
  ).toMatchObject([{ outputs: 2, registered: 1, outcome: 'completed' }]);
});
