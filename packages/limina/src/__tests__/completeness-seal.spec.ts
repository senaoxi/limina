import { channel } from 'node:diagnostics_channel';
import { expect, it, vi } from 'vitest';
import { isExecutionComplete } from '../core/build-graph/candidate-completeness-seal';
import * as nativeAnalysis from '../core/build-graph/native-analysis-evidence';
import { nativeAnalysisContexts } from '../core/build-graph/native-analysis-payload';
import { collectExecutionReferenceClosure } from '../typecheck/admission/reference-closure';
import { createCheckerTarget } from '../typecheck/targets';
import { prepareAndMaterializeGeneratedTsconfigGraph } from './helpers/generated-graph';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

vi.hoisted(() => vi.stubEnv('LIMINA_WORKFLOW', 'shadow'));

it.each([
  'missing output page',
  'missing output page before candidate validation',
  'copied candidate',
  'empty invocation closure',
])('requires exact execution completeness for %s', async (mutation) => {
  const fixture = await createSemanticRepairFixture({
    'package.json': '{"name":"completeness","private":true,"type":"module"}',
    'pnpm-workspace.yaml': 'packages:\n  - .\n',
    'tsconfig.json': JSON.stringify({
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
    }),
    'index.ts': 'export const value = 1;',
  });
  const observations = channel('limina.workflow.shadow');
  const observe = vi.fn();
  const isPageDroppedBeforeSeal =
    mutation === 'missing output page before candidate validation';
  const retain = nativeAnalysis.retainNativeAnalysis;
  const spy = isPageDroppedBeforeSeal
    ? vi
        .spyOn(nativeAnalysis, 'retainNativeAnalysis')
        .mockImplementation((analysis, snapshot, output) => {
          if (output === undefined) retain(analysis, snapshot);
        })
    : undefined;
  observations.subscribe(observe);
  try {
    const sourceConfigPath = fixture.path('tsconfig.json');
    const config = withFixtureGovernanceRoot({
      rootDir: fixture.root,
      configPath: fixture.path('limina.config.mjs'),
      cache: false,
      regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
    });
    const graph = await prepareAndMaterializeGeneratedTsconfigGraph(config);
    const checker = graph.checkers.find((item) => item.name === 'tsc')!;
    const outputConfig = graph.configToOutputBuild
      .get('tsc')!
      .get(sourceConfigPath)!.path;
    const output = createCheckerTarget({
      checker,
      configPath: outputConfig,
      executionKind: 'build',
      projectRootDir: fixture.root,
      sourceConfigPath,
    });
    const declaration = createCheckerTarget({
      ...output,
      checker,
      configPath: graph.sourceToDts.get('tsc')!.get(sourceConfigPath)!,
      executionKind: 'build',
      projectRootDir: fixture.root,
    });
    const closure = collectExecutionReferenceClosure(graph, output, config);
    const analysis = graph.dependencyAnalysis!;
    if (isPageDroppedBeforeSeal) {
      expect(graph.outputProjections?.[0]?.contextId).toEqual(
        expect.any(String),
      );
      expect(analysis.outcome?.buildAdmission.state).toBe('admitted');
      expect(observe.mock.calls.map(([event]) => event)).toContainEqual({
        purpose: 'candidate-seal',
        matches: false,
      });
      await expect(isExecutionComplete(graph, closure, output)).resolves.toBe(
        false,
      );
      return;
    }
    await expect(isExecutionComplete(graph, closure, output)).resolves.toBe(
      true,
    );

    if (mutation === 'missing output page') {
      const evidence = analysis.nativeEvidence!;
      analysis.nativeEvidence = evidence.filter((entry) =>
        nativeAnalysisContexts(entry).every(
          (context) => context.inputs.config !== outputConfig,
        ),
      );
      expect(analysis.nativeEvidence).toHaveLength(evidence.length - 1);
      const declarationClosure = collectExecutionReferenceClosure(
        graph,
        declaration,
        config,
      );
      await expect(
        isExecutionComplete(graph, declarationClosure, declaration),
      ).resolves.toBe(true);
    } else if (mutation === 'copied candidate') {
      analysis.candidate = { ...analysis.candidate! };
    } else {
      closure.configs.clear();
    }
    await expect(isExecutionComplete(graph, closure, output)).resolves.toBe(
      false,
    );
  } finally {
    observations.unsubscribe(observe);
    spy?.mockRestore();
    await fixture.cleanup();
  }
});

it('seals a discovered empty workspace without inventing source work', async () => {
  const fixture = await createSemanticRepairFixture({
    'package.json':
      '{"name":"empty-completeness","private":true,"type":"module"}',
    'pnpm-workspace.yaml': 'packages:\n  - .\n',
    'tsconfig.json': '{"files":[],"references":[]}',
  });
  const observations = channel('limina.workflow.shadow');
  const observe = vi.fn();
  observations.subscribe(observe);
  try {
    const config = withFixtureGovernanceRoot({
      rootDir: fixture.root,
      configPath: fixture.path('limina.config.mjs'),
      cache: false,
      regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
    });
    const graph = await prepareAndMaterializeGeneratedTsconfigGraph(config);
    expect(graph.dependencyAnalysis?.candidate?.configPaths).toEqual([]);
    expect(graph.dependencyAnalysis?.outcome?.buildAdmission.state).toBe(
      'admitted',
    );
    expect(observe.mock.calls.map(([event]) => event)).toEqual(
      expect.arrayContaining([
        { purpose: 'source-seal', matches: true },
        { purpose: 'candidate-seal', matches: true },
      ]),
    );
  } finally {
    observations.unsubscribe(observe);
    await fixture.cleanup();
  }
});
