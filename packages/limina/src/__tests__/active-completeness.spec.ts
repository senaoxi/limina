import { channel } from 'node:diagnostics_channel';
import * as sourceSeals from '../core/build-graph/source-completeness-seal';
import { createPreflightGenerationController } from '../preflight/generation';

import { existsSync, writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { assessCompilationPrerequisites } from '../core/build-graph/analysis-admission';
import { isExecutionComplete } from '../core/build-graph/candidate-completeness-seal';
import { materializeGeneratedArtifactPlan } from '../core/build-graph/materializer';
import * as nativeAnalysis from '../core/build-graph/native-analysis-evidence';
import {
  nativeAnalysisContexts,
  nativeQueries,
} from '../core/build-graph/native-analysis-payload';
import { LiminaPreflightManager } from '../preflight/manager';
import { ExecutionAdmission } from '../typecheck/admission/execution-admission';
import { collectExecutionReferenceClosure } from '../typecheck/admission/reference-closure';
import { createCheckerTarget } from '../typecheck/targets';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { observeNativeIssuance } from './helpers/issued-observation';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

vi.hoisted(() => vi.stubEnv('LIMINA_WORKFLOW', 'active'));

async function createWorkspace(isEmpty = false) {
  const fixture = await createSemanticRepairFixture({
    'package.json':
      '{"name":"active-completeness","private":true,"type":"module"}',
    'pnpm-workspace.yaml': 'packages:\n  - .\n',
    'tsconfig.json': JSON.stringify(
      isEmpty
        ? { files: [], references: [] }
        : {
            compilerOptions: {
              strict: true,
              module: 'ESNext',
              moduleResolution: 'Bundler',
              target: 'ES2020',
              types: [],
            },
            files: ['index.ts'],
            liminaOptions: {
              outputs: { target: 'ES2019', rootDir: '.', outDir: './dist' },
            },
          },
    ),
    ...(!isEmpty && { 'index.ts': 'export const value = 1;' }),
  });
  const config = withFixtureGovernanceRoot({
    rootDir: fixture.root,
    configPath: fixture.path('limina.config.mjs'),
    cache: false,
    regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
  });
  return { fixture, preflight: new LiminaPreflightManager({ config }) };
}

it('requires the issued candidate and complete scope for direct compilation admission', async () => {
  const { fixture, preflight } = await createWorkspace();
  try {
    const graph = await preflight.ensureGeneratedGraph();
    const analysis = graph.dependencyAnalysis!;
    const candidate = analysis.candidate!;
    const configs = new Set(candidate.configPaths);
    expect(configs.size).toBe(1);
    for (const entry of analysis.nativeEvidence!) {
      expect(entry).not.toHaveProperty('snapshot');
      expect(entry).not.toHaveProperty('referenceProjection');
      expect(Reflect.get({ ...entry }, 'snapshot')).toBeUndefined();
    }
    expect(
      assessCompilationPrerequisites(analysis, candidate, configs),
    ).toMatchObject({ unknown: [], denied: [] });
    expect(
      assessCompilationPrerequisites(analysis, { ...candidate }, configs)
        .unknown,
    ).not.toEqual([]);
    expect(
      assessCompilationPrerequisites({ ...analysis }, candidate, configs)
        .unknown,
    ).not.toEqual([]);
    expect(
      assessCompilationPrerequisites(analysis, candidate, new Set()).unknown,
    ).not.toEqual([]);
    analysis.nativeEvidence = [];
    expect(
      assessCompilationPrerequisites(analysis, candidate, configs).unknown,
    ).not.toEqual([]);
  } finally {
    preflight.dispose();
    await fixture.cleanup();
  }
});

describe('archived source ownership', () => {
  const observed = observeNativeIssuance();
  it('restores local imports without returning Native page objects', async () => {
    const { fixture, preflight } = await createWorkspace();
    try {
      const config = fixture.path('tsconfig.json');
      writeFileSync(
        config,
        JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            types: [],
          },
          files: ['index.ts', 'value.ts'],
        }),
      );
      writeFileSync(
        fixture.path('index.ts'),
        "export { value } from './value';",
      );
      writeFileSync(fixture.path('value.ts'), 'export const value = 1;');
      const graph = await preflight.ensureGeneratedGraph();
      const entry = graph.dependencyAnalysis!.nativeEvidence!.find((entry) =>
        nativeAnalysisContexts(entry).some(
          (context) => context.inputs.config === config,
        ),
      )!;
      const { snapshot } = observed(entry);
      const local = graph.ownershipPlan.dependencyFacts.find(
        (fact) => fact.importRecord.specifier === './value',
      )!.nativeEvidence!;
      const obligation = snapshot.obligations.find((row) =>
        row.requestIds.includes(local.requestId),
      );
      const coverage = snapshot.coverage.find(
        (row) => row.target.lexicalPath === fixture.path('value.ts'),
      );
      expect(obligation).toBeDefined();
      expect(coverage).toBeDefined();
      expect(local.obligation).toEqual(obligation);
      expect(local.obligation).not.toBe(obligation);
      expect(local.coverage).toEqual(coverage);
      expect(local.coverage).not.toBe(coverage);
      expect(Object.isFrozen(local.coverage)).toBe(true);
    } finally {
      preflight.dispose();
      await fixture.cleanup();
    }
  });
});

it('admits a discovered empty workspace with its issued empty candidate', async () => {
  const { fixture, preflight } = await createWorkspace(true);
  try {
    const graph = await preflight.ensureGeneratedGraph();
    const analysis = graph.dependencyAnalysis!;
    const candidate = analysis.candidate!;
    expect(candidate.configPaths).toEqual([]);
    expect(
      assessCompilationPrerequisites(analysis, candidate, new Set()),
    ).toMatchObject({ unknown: [], denied: [] });
    delete analysis.nativeEvidence;
    expect(
      assessCompilationPrerequisites(analysis, candidate, new Set()).unknown,
    ).not.toEqual([]);
  } finally {
    preflight.dispose();
    await fixture.cleanup();
  }
});

it('refuses graph materialization if a Native output observation is lost before admission', async () => {
  const { fixture, preflight } = await createWorkspace();
  const events: unknown[] = [];
  const observe = (event: unknown) => {
    events.push(event);
  };
  const workflow = channel('limina.workflow.lifecycle');
  workflow.subscribe(observe);
  const retain = nativeAnalysis.retainNativeAnalysis;
  const dropOutput = vi
    .spyOn(nativeAnalysis, 'retainNativeAnalysis')
    .mockImplementation((analysis, snapshot, output) => {
      if (output === undefined) retain(analysis, snapshot);
    });
  try {
    await expect(
      preflight.ensureGeneratedArtifactsMaterialized(),
    ).rejects.toThrow(/evidence (pages|is incomplete)|unavailable/iu);
    expect(events).toContainEqual(
      expect.objectContaining({ stage: 'analysisStart' }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ stage: 'buildEnd' }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ stage: 'projectCacheResolved' }),
    );
    expect(existsSync(fixture.path('.limina/manifest.json'))).toBe(false);
  } finally {
    workflow.unsubscribe(observe);
    dropOutput.mockRestore();
    preflight.dispose();
    await fixture.cleanup();
  }
});

it('rechecks an issued graph under the write lease before starting the artifact transaction', async () => {
  const { fixture, preflight } = await createWorkspace();
  try {
    const graph = await preflight.ensureGeneratedGraph();
    const analysis = graph.dependencyAnalysis!;
    const entries = analysis.nativeEvidence!;
    const output = graph.outputProjections![0]!.generatedConfig;
    await expect(
      materializeGeneratedArtifactPlan(
        preflight.artifactNamespace,
        graph.artifactPlan,
        {
          afterPlanSafetyValidation: () => {
            analysis.nativeEvidence = entries.filter((entry) =>
              nativeAnalysisContexts(entry).every(
                (item) => item.inputs.config !== output,
              ),
            );
          },
        },
      ),
    ).rejects.toThrow(/incomplete/iu);
    expect(existsSync(output)).toBe(false);
    expect(existsSync(fixture.path('.limina/manifest.json'))).toBe(false);
    analysis.nativeEvidence = entries;
    await preflight.ensureGeneratedArtifactsMaterialized();
    expect(existsSync(output)).toBe(true);
  } finally {
    preflight.dispose();
    await fixture.cleanup();
  }
});

it('rechecks output compilation evidence before issuing a new execution permit', async () => {
  const { fixture, preflight } = await createWorkspace();
  try {
    const { graph } = await preflight.ensureGeneratedArtifactsMaterialized();
    const source = fixture.path('tsconfig.json');
    const output = graph.configToOutputBuild.get('tsc')!.get(source)!.path;
    const checker = graph.checkers.find((item) => item.name === 'tsc')!;
    const target = createCheckerTarget({
      checker,
      configPath: output,
      executionKind: 'build',
      projectRootDir: fixture.root,
    });
    const declaration = createCheckerTarget({
      checker,
      configPath: graph.sourceToDts.get('tsc')!.get(source)!,
      executionKind: 'build',
      projectRootDir: fixture.root,
    });
    const admission = new ExecutionAdmission(preflight, graph, [
      target,
      declaration,
    ]);
    const closure = collectExecutionReferenceClosure(
      graph,
      target,
      preflight.config,
    );
    const pending = isExecutionComplete(graph, closure, target);
    target.args.push('--help');
    await expect(pending).resolves.toBe(false);
    target.args.pop();
    const launch = vi.fn(() => Promise.resolve('started'));
    await expect(
      admission.withAuthorizedTarget(target, 'launch', launch),
    ).resolves.toEqual({ state: 'executed', value: 'started' });
    const analysis = graph.dependencyAnalysis!;
    const original = analysis.nativeEvidence!;
    const isOutputPage = (entry: (typeof original)[number]) =>
      nativeAnalysisContexts(entry).some(
        (context) => context.inputs.config === output,
      );
    analysis.nativeEvidence = original.map((entry) =>
      isOutputPage(entry) ? { ...entry } : entry,
    );
    await expect(
      admission.withAuthorizedTarget(declaration, 'launch', launch),
    ).resolves.toEqual({ state: 'executed', value: 'started' });
    analysis.nativeEvidence = original.filter((entry) =>
      nativeAnalysisContexts(entry).every(
        (context) => context.inputs.config !== output,
      ),
    );
    expect(analysis.nativeEvidence).toHaveLength(original.length - 1);
    await expect(
      admission.withAuthorizedTarget(target, 'launch', launch),
    ).resolves.toMatchObject({
      state: 'refused',
      rejection: {
        decision: 'unavailable',
        diagnostics: [
          expect.objectContaining({
            code: 'LIMINA_EXECUTION_COMPILATION_UNAVAILABLE',
          }),
        ],
      },
    });
    expect(launch).toHaveBeenCalledTimes(2);
  } finally {
    preflight.dispose();
    await fixture.cleanup();
  }
});

it('requires locked source receipts before ownership can finish', async () => {
  const { fixture, preflight } = await createWorkspace();
  const drop = vi
    .spyOn(sourceSeals, 'recordSourceWork')
    .mockImplementation(() => {});
  try {
    await expect(
      preflight.providers.ownership.getOwnershipProjection(),
    ).rejects.toThrow(/source completeness/iu);
    expect(drop).toHaveBeenCalled();
  } finally {
    drop.mockRestore();
    preflight.dispose();
    await fixture.cleanup();
  }
});

it('retires candidate authority while the previous provider is still borrowed', async () => {
  const { fixture, preflight } = await createWorkspace();
  const release = preflight.retainActiveProviders();
  try {
    const old = (await preflight.ensureGeneratedGraph()).dependencyAnalysis!;
    const candidate = old.candidate!;
    const configs = new Set(candidate.configPaths);
    const before = sourceSeals.sourceCompletenessSeal(old)!;
    const page = before.pages[0]!;
    const request = { pages: [page], purpose: 'source' } as const;
    const entry = old.nativeEvidence!.find((item) =>
      before.reader.isBound(page, item),
    )!;
    const lease = await before.reader.reserveAndVerifyPages(request);
    createPreflightGenerationController(preflight).startNextGeneration();
    expect(
      before.reader.withSyncEvidence(
        lease,
        (view) =>
          view.matches(page, entry) &&
          nativeQueries.hasObservedPartition(entry),
      ),
    ).toBe(true);
    await expect(before.reader.verify(request, () => true)).rejects.toThrow(
      /retired/iu,
    );
    expect(() => nativeQueries.hasObservedPartition(entry)).toThrow(
      /retired/iu,
    );
    expect(
      assessCompilationPrerequisites(old, candidate, configs).unknown,
    ).not.toEqual([]);
    const fresh = (await preflight.ensureGeneratedGraph()).dependencyAnalysis!;
    const after = sourceSeals.sourceCompletenessSeal(fresh)!;
    expect(before).toMatchObject({ generation: 0, providerGeneration: 0 });
    expect(after).toMatchObject({
      generation: 1,
      providerGeneration: 1,
      toolchain: before.toolchain,
    });
    expect(after.runToken).not.toBe(before.runToken);
    expect(
      assessCompilationPrerequisites(fresh, fresh.candidate!, configs).unknown,
    ).toEqual([]);
  } finally {
    release();
    preflight.dispose();
    await fixture.cleanup();
  }
});

it('shares provider retirement with independent producer collections', async () => {
  const { fixture, preflight } = await createWorkspace();
  try {
    const clock = createPreflightGenerationController(preflight);
    clock.startNextGeneration();
    const producer = (await preflight.ensureProducerBuildPlan())
      .dependencyAnalysis!;
    const complete = (await preflight.ensureGeneratedGraph())
      .dependencyAnalysis!;
    const issued = sourceSeals.sourceCompletenessSeal(producer)!;
    expect(issued).toMatchObject({ generation: 1, providerGeneration: 1 });
    expect(issued.runToken).not.toBe(
      sourceSeals.sourceCompletenessSeal(complete)!.runToken,
    );
    clock.startNextGeneration();
    expect(sourceSeals.sourceCompletenessSeal(producer)).toBeUndefined();
    expect(sourceSeals.sourceCompletenessSeal(complete)).toBeUndefined();
  } finally {
    preflight.dispose();
    await fixture.cleanup();
  }
});

it('reuses Stage B1 ownership projection when preparing producer build plan before complete graph', async () => {
  const { fixture, preflight } = await createWorkspace();
  try {
    const observer = new AnalysisObserver(
      'producer-ownership-reuse',
      performance.now(),
    );
    await runWithProfile(observer, async () => {
      await preflight.providers.buildGraph.getOwnershipProjection();
      await preflight.ensureProducerBuildPlan();
    });
    const snapshot = observer.snapshot();
    const ownershipRuns = snapshot.work.filter(
      ({ op }) => op === 'checker-ownership-discovery',
    );
    const coreAnalyze = snapshot.work.find(({ op }) => op === 'core.analyze');
    const producerCore = snapshot.work.find(
      ({ op }) => op === 'graph.prepare.core',
    );
    expect(ownershipRuns).toHaveLength(1);
    expect(coreAnalyze).toBeDefined();
    expect(producerCore).toBeDefined();
    expect(snapshot.links).toContainEqual(
      expect.objectContaining({
        kind: 'uses-result',
        from: producerCore!.id,
        to: coreAnalyze!.id,
      }),
    );
  } finally {
    preflight.dispose();
    await fixture.cleanup();
  }
});
