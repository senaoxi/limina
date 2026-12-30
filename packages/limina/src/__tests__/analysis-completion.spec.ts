import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  candidateAdmission,
  type CandidateBuildPlan,
} from '../core/build-graph/analysis-admission';
import { retainAnalysisFailure } from '../core/build-graph/analysis-failure';
import { finishAnalysisOutcome } from '../core/build-graph/analysis-outcome';
import {
  type CompilationInputs,
  projectCompilationPrerequisite,
} from '../core/build-graph/compilation-prerequisite';
import {
  bindCompilationProjection,
  bindCurrentCompilationContexts,
  bindExecutionCompilationProjection,
  projections,
} from '../core/build-graph/compilation-projection';
import {
  beginCoreCollection,
  coreCollectionRun,
  recordCoreWork,
} from '../core/build-graph/core-collection-run';
import {
  mergeNativeAnalysis,
  retainNativeAnalysis,
} from '../core/build-graph/native-analysis-evidence';
import { analyzeProjectDependencies } from '../core/build-graph/prepare';
import { selectProviderIdentity } from '../core/build-graph/provider-selection';
import type { DependencyAnalysisResult } from '../core/build-graph/types';
import { createProjectDependencyCaches } from '../core/project-dependencies/cache';
import { nativeHostContract } from '../core/typescript-semantic/compiler-path-key';
import { createNativeDependencyContext } from '../core/typescript-semantic/native-context-factory';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic/workspace-source-boundary';
import {
  type CoreWorkItem,
  summarizeCoreCollection,
} from '../domain/analysis/core-collection';
import { summarizeCompilationObligation } from '../domain/analysis/native-obligation';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { observeNativeIssuance } from './helpers/issued-observation';
import { createFixturePathResolver } from './helpers/path';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const observed = observeNativeIssuance();

const item: CoreWorkItem = {
  id: 'a',
  configPath: 'A',
  phase: 'locked',
  family: 'typescript',
  eligibility: 'eligible',
  execution: 'completed',
};
const governance = {
  scope: 'generated-graph' as const,
  state: 'compliant' as const,
  diagnostics: [],
};
const transaction = { state: 'not-requested' as const, failures: [] };
const analysis = (): DependencyAnalysisResult => ({
  complete: true,
  diagnostics: [],
  facts: [],
  nativeEvidence: [],
  referenceValidation: { state: 'admitted', diagnostics: [] },
  candidate: { configPaths: ['A'], references: [], schedules: [] },
});

it('retains the ordered diagnostics and unresolved requests from a large checker', () => {
  const target = analysis();
  const source = analysis();
  const requests = ['one', 'two'].map((specifier, index) => ({
    sourceConfig: 'tsconfig.json',
    file: 'index.ts',
    line: index + 1,
    specifier,
  }));
  target.diagnostics.push('previous');
  target.unresolvedDependencies = [requests[1]!];
  source.unresolvedDependencies = Array.from(
    { length: 200_000 },
    (_, index) => requests[index % requests.length]!,
  );
  source.diagnostics = source.unresolvedDependencies.map(
    (request) => request.specifier,
  );

  mergeNativeAnalysis(target, source);

  expect(target.unresolvedDependencies).toHaveLength(200_001);
  expect(target.unresolvedDependencies[0]).toBe(requests[1]);
  expect(target.diagnostics).toHaveLength(200_001);
  expect(target.diagnostics[0]).toBe('previous');
  expect(
    source.unresolvedDependencies.every(
      (request, index) =>
        target.unresolvedDependencies![index + 1] === request &&
        target.diagnostics[index + 1] === request.specifier,
    ),
  ).toBe(true);
});

it('retains large batches of Core facts and skips previously retained relations', () => {
  const caches = createProjectDependencyCaches();
  const result = analysis();
  const prior = {
    fromConfigPath: 'A',
    toConfigPath: 'B',
    file: 'a.ts',
    specifier: './b',
  };
  const added = { ...prior, file: 'a2.ts' };
  beginCoreCollection(caches, true);
  const facts = coreCollectionRun(caches).facts!;
  result.facts.push(prior);
  for (let index = 0; index < 150_000; index++) facts.push(added);
  facts.push({ ...prior });

  finishAnalysisOutcome(result, caches, governance);
  finishAnalysisOutcome(result, caches, governance);

  expect(result.facts).toHaveLength(150_001);
  expect(result.facts[0]).toBe(prior);
  expect(result.facts.slice(1).every((fact) => fact === added)).toBe(true);
});

describe('Core scheduling and candidate admission', () => {
  it('completes all eligible work with an unavailable independent authority', () => {
    const core = summarizeCoreCollection({
      closed: true,
      entries: [
        item,
        {
          ...item,
          id: 'b',
          configPath: 'B',
          eligibility: 'unavailable',
          execution: 'not-run',
        },
      ],
      executionFailureIds: [],
    });
    expect(core.dispatch).toBe('completed');
    expect(
      candidateAdmission(analysis(), {
        core,
        governance,
        graphTransaction: transaction,
      }).state,
    ).toBe('admitted');
    const needsB = analysis();
    needsB.candidate = {
      configPaths: ['A', 'B'],
      references: [],
      schedules: [],
    };
    expect(
      candidateAdmission(needsB, {
        core,
        governance,
        graphTransaction: transaction,
      }).state,
    ).toBe('unavailable');
  });
  it('cannot claim complete when governance skips an eligible entry', () => {
    const core = summarizeCoreCollection({
      closed: true,
      entries: [{ ...item, execution: 'not-run' }],
      executionFailureIds: [],
    });
    expect(core.dispatch).toBe('incomplete');
    expect(
      candidateAdmission(analysis(), {
        core,
        governance,
        graphTransaction: transaction,
      }).state,
    ).toBe('unavailable');
  });
  it('does not admit an omitted candidate prerequisite', () => {
    const core = summarizeCoreCollection({
      closed: true,
      entries: [],
      executionFailureIds: [],
    });
    expect(
      candidateAdmission(analysis(), {
        core,
        governance,
        graphTransaction: transaction,
      }).state,
    ).toBe('unavailable');
  });
  it('distinguishes missing locked phases from incomplete baseline entries per config', () => {
    const multi = analysis();
    multi.candidate = {
      configPaths: ['A', 'B'],
      references: [],
      schedules: [],
    };
    const core = summarizeCoreCollection({
      closed: true,
      entries: [
        { ...item, id: 'a-base', configPath: 'A', phase: 'baseline' },
        {
          ...item,
          id: 'b-base',
          configPath: 'B',
          phase: 'baseline',
          execution: 'failed',
          reason: 'baseline parse error',
        },
        { ...item, id: 'b-lock', configPath: 'B', phase: 'locked' },
      ],
      executionFailureIds: ['b-base'],
    });
    const admission = candidateAdmission(multi, {
      core,
      governance,
      graphTransaction: transaction,
    });
    expect(admission.state).toBe('unavailable');
    expect(admission.reasons).toContain(
      'A: locked collection was not scheduled.',
    );
    expect(admission.reasons).toContain('B: baseline parse error (baseline)');
  });
  it('keeps completed Core immutable when the post-collection transaction fails', () => {
    const caches = createProjectDependencyCaches();
    recordCoreWork(caches, item);
    coreCollectionRun(caches).closed = true;
    const result = analysis();
    finishAnalysisOutcome(result, caches, governance);
    const core = structuredClone(result.outcome!.core);
    retainAnalysisFailure(caches, new Error('output projection failed'));
    finishAnalysisOutcome(result, caches, governance);
    expect(result.outcome!.core).toEqual(core);
    expect(result.outcome!.execution).toBe('completed');
    expect(result.outcome!.graphTransaction.state).toBe('failed');
    expect(result.outcome!.buildAdmission.state).toBe('unavailable');
  });
  it('reports an actual Core failure independently of a drained worklist', () => {
    const caches = createProjectDependencyCaches();
    recordCoreWork(caches, { ...item, execution: 'failed' });
    retainAnalysisFailure(caches, new Error('compiler failed'), 'A');
    coreCollectionRun(caches).closed = true;
    const result = analysis();
    finishAnalysisOutcome(result, caches, governance);
    expect(result.outcome!.core.dispatch).toBe('completed');
    expect(result.outcome!.execution).toBe('failed');
    expect(result.outcome!.buildAdmission.state).toBe('unavailable');
  });
});

it('starts a fresh execution ledger when dependency caches are reused', () => {
  const caches = createProjectDependencyCaches();
  coreCollectionRun(caches).closed = true;
  beginCoreCollection(caches);
  retainAnalysisFailure(caches, new Error('new compiler failure'), 'A');
  expect(coreCollectionRun(caches).failureIds.size).toBe(1);
  expect(coreCollectionRun(caches).transactionFailures).toEqual([]);
});

it('retains a usable candidate outside an actual failure scope', () => {
  const caches = createProjectDependencyCaches();
  recordCoreWork(caches, item);
  recordCoreWork(caches, { ...item, configPath: 'B', execution: 'failed' });
  retainAnalysisFailure(caches, new Error('B compiler failed'), 'B');
  coreCollectionRun(caches).closed = true;
  const result = analysis();
  finishAnalysisOutcome(result, caches, governance);
  expect(result.outcome!.execution).toBe('partial');
  expect(result.outcome!.core.dispatch).toBe('completed');
  expect(result.outcome!.buildAdmission.state).toBe('admitted');
});

it.each([
  { noResolve: false, hasRawReference: false, json: false },
  { noResolve: true, hasRawReference: false, json: false },
  { noResolve: false, hasRawReference: true, json: false },
  { noResolve: false, hasRawReference: false, json: true },
])(
  'rebinds Native declaration prerequisites (noResolve=$noResolve, rawReference=$hasRawReference, json=$json)',
  async ({ noResolve, hasRawReference, json }) => {
    const fixture = await createSemanticRepairFixture({
      'package.json': JSON.stringify({
        name: 'admission-contract',
        private: true,
        type: 'module',
      }),
      'pnpm-workspace.yaml': 'packages:\n  - .\n',
      'limina.config.mjs': 'export default {};',
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          { path: './tsconfig.a.json' },
          { path: './tsconfig.b.json' },
        ],
      }),
      'tsconfig.a.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          types: [],
          noEmit: true,
          noResolve,
          resolveJsonModule: json,
        },
        files: ['a.ts'],
        liminaOptions: {
          implicitRefs: [
            {
              path: './tsconfig.b.json',
              reason: 'explicit candidate relation',
            },
          ],
        },
      }),
      'tsconfig.b.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', types: [], noEmit: true },
        files: [json ? 'b.json' : 'b.ts'],
      }),
      'a.ts': json
        ? 'import b from "./b.json"; export const a = b;'
        : 'import { b } from "./b.js"; export const a = b;',
      'b.json': '{"b":1}',
      'b.ts': 'export const b = 1;',
    });
    try {
      const config = withFixtureGovernanceRoot({
        rootDir: fixture.root,
        configPath: fixture.path('limina.config.mjs'),
        regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
      });
      const evidence = await analyzeProjectDependencies(config, {
        artifactNamespace: createLiminaArtifactNamespace({
          rootDir: fixture.root,
          generation: 0,
        }),
      });
      if (hasRawReference) bindSatisfiedNativeContext(evidence, fixture);
      // This test isolates compilation prerequisites after final structure has
      // passed. Analysis-only results must otherwise remain unavailable.
      expect(evidence.referenceValidation).toBeUndefined();
      expect(evidence.outcome!.buildAdmission.state).toBe('unavailable');
      evidence.referenceValidation = { state: 'admitted', diagnostics: [] };
      const original = JSON.stringify(evidence.nativeEvidence);
      const pair = {
        from: fixture.path('tsconfig.a.json'),
        to: fixture.path('tsconfig.b.json'),
      };
      const assess = (
        references: (typeof pair)[],
        schedules: (typeof pair)[],
      ) =>
        candidateAdmission(
          {
            ...evidence,
            candidate: Object.assign(evidence.candidate!, {
              references,
              schedules,
            }),
          },
          evidence.outcome!,
        ).state;
      expect(assess([pair], [])).toBe('admitted');
      const expectedSummary = noResolve
        ? 'not-required'
        : json
          ? 'unknown'
          : hasRawReference
            ? 'already-satisfied'
            : 'required';
      const locked = evidence
        .nativeEvidence!.map(observed)
        .flatMap(({ snapshot }) =>
          snapshot.obligations.filter((obligation) =>
            snapshot.contexts.some(
              (context) =>
                context.id === obligation.consumerContextId &&
                context.authority.phase === 'locked',
            ),
          ),
        );
      expect(
        locked.some(
          (obligation) =>
            obligation.consumerConfigId === pair.from &&
            summarizeCompilationObligation(obligation) === expectedSummary,
        ),
      ).toBe(true);
      if (!noResolve) assertRelationIdentity(evidence, pair);

      const missing = noResolve ? 'admitted' : json ? 'unavailable' : 'denied';
      expect(assess([], [pair])).toBe(missing);
      expect(assess([], [])).toBe(missing);
      expect(JSON.stringify(evidence.nativeEvidence)).toBe(original);
      expect(
        candidateAdmission(
          {
            ...evidence,
            candidate: {
              configPaths: [pair.to],
              references: [],
              schedules: [],
            },
          },
          evidence.outcome!,
        ).state,
      ).toBe('admitted');
    } finally {
      await fixture.cleanup();
    }
  },
);

function bindSatisfiedNativeContext(
  evidence: DependencyAnalysisResult,
  fixture: Awaited<ReturnType<typeof createSemanticRepairFixture>>,
): void {
  // The public source-config reader rejects handwritten references. Exercise
  // the internal admission contract with a real referenced Native Program.
  const configPath = fixture.path('tsconfig.a.json');
  const parsed = fixture.parse('tsconfig.a.json');
  const coverage = evidence
    .nativeEvidence!.map(observed)
    .flatMap(({ snapshot }) => snapshot.coverageIndexes)[0]!;
  const context = createNativeDependencyContext({
    configPath,
    fileNames: parsed.fileNames,
    options: { ...parsed.options, composite: true },
    projectReferences: [{ path: fixture.path('tsconfig.b.json') }],
    compilationObligationScope: 'generated-declaration-project-v1',
    analysisBinding: { phase: 'locked', checker: 'tsc' },
    workspaceSourceBoundary: createWorkspaceSourceBoundary(
      parsed.fileNames,
      undefined,
      coverage,
    ),
  });
  try {
    const current = projections.get(evidence.candidate!)!.contexts;
    const snapshot = context.nativeEvidence!;
    expect(
      snapshot.obligations.some(
        (obligation) =>
          summarizeCompilationObligation(obligation) === 'already-satisfied',
      ),
    ).toBe(true);
    evidence.nativeEvidence = evidence.nativeEvidence!.filter((entry) =>
      observed(entry).snapshot.contexts.every(
        (item) => item.inputs.config !== configPath,
      ),
    );
    retainNativeAnalysis(evidence, snapshot);
    bindCurrentCompilationContexts(evidence.candidate, [
      ...current.filter((item) => item.inputs.config !== configPath),
      ...snapshot.contexts,
    ]);
  } finally {
    context.dispose();
  }
}

function assertRelationIdentity(
  evidence: DependencyAnalysisResult,
  pair: { from: string; to: string },
): void {
  const original = evidence.candidate!;
  const projection = projections.get(original)!;
  const source = projection.sources.find(
    (unit) => unit.configPath === pair.from,
  )!;
  const provider = projection.sources.find(
    (unit) => unit.configPath === pair.to,
  )!;
  if (
    !('dtsConfigPath' in source.buildProjection) ||
    !('dtsConfigPath' in provider.buildProjection)
  )
    throw new Error('Expected real declaration projection');
  const reference = {
    kind: 'declaration',
    from: {
      sourceConfigPath: pair.from,
      checkerName: source.primaryCheckerName,
    },
    to: { sourceConfigPath: pair.to, checkerName: provider.primaryCheckerName },
    fromConfigPath: source.buildProjection.dtsConfigPath,
    toConfigPath: provider.buildProjection.dtsConfigPath,
  };
  const assess = (candidate: CandidateBuildPlan) =>
    candidateAdmission({ ...evidence, candidate }, evidence.outcome!).state;
  const serialized = JSON.stringify(original);
  expect(assess(JSON.parse(serialized))).not.toBe('admitted');
  const otherChecker = {
    ...reference,
    to: { ...reference.to, checkerName: 'wrong-checker' },
  };
  for (const [references, admitted] of [
    [[reference], true],
    // A pair can have several Checker bindings. Neither order nor an empty
    // execution projection may substitute for an exact match.
    [[otherChecker, reference], true],
    [[reference, otherChecker], true],
    [[], false],
    [[{ ...reference, kind: 'framework-schedule' }], false],
    [[otherChecker], false],
    [
      [{ ...reference, toConfigPath: source.buildProjection.dtsConfigPath }],
      false,
    ],
  ] as const) {
    const candidate = { ...original, references: [pair], schedules: [pair] };
    bindExecutionCompilationProjection(original, candidate, {
      sources: projection.sources,
      references,
      consumers: [reference.from],
    });
    expect(assess(candidate) === 'admitted').toBe(admitted);
  }
  const current = projection.contexts;
  bindCurrentCompilationContexts(
    original,
    current.map((context) => ({
      ...context,
      epoch: `${context.epoch}-replaced`,
    })),
  );
  expect(assess(original)).not.toBe('admitted');
  bindCurrentCompilationContexts(original, current);
  expect(assess(original)).toBe('admitted');
}

describe('indexed build-graph lookups', () => {
  it('preserves snapshot request/coverage order across multi-request obligations and updates on array growth', () => {
    const file = createFixturePathResolver(tmpdir());
    const consumerConfig = file('consumer', 'tsconfig.json');
    const providerConfig = file('provider', 'tsconfig.json');
    const firstTarget = file('provider', 'src', 'a.ts');
    const secondTarget = file('provider', 'src', 'b.ts');
    const context = {
      id: 'ctx-1',
      epoch: 'ep-1',
      collectionId: 'col-1',
      authority: {
        phase: 'locked' as const,
        family: 'typescript' as const,
        selectionEvidenceIds: [],
      },
      inputs: {
        hostContract: nativeHostContract(),
        config: consumerConfig,
        sourceConfig: consumerConfig,
      },
    } as unknown as CompilationInputs['contexts'][number];
    const idA = {
      lexicalPath: firstTarget,
      physical: {
        state: 'verified' as const,
        canonicalId: 'canon-a',
        inputVersion: 'v1',
      },
    };
    const idB = {
      lexicalPath: secondTarget,
      physical: {
        state: 'verified' as const,
        canonicalId: 'canon-b',
        inputVersion: 'v1',
      },
    };
    const origin = {
      source: 'typescript-observation' as const,
      family: 'typescript' as const,
      context,
    };
    const requests = [
      { id: 'req-1', origin },
      { id: 'req-2', origin },
    ] as unknown as CompilationInputs['requests'][number][];
    const resolutions = [
      { requestId: 'req-1', target: idA },
      { requestId: 'req-2', target: idB },
      { requestId: 'req-2', target: idA },
    ] as unknown as CompilationInputs['resolutions'][number][];
    const coverage = [
      {
        state: 'unique',
        completeness: 'complete',
        target: idA,
        members: [
          { configId: providerConfig, checker: 'tsc', match: 'lexical' },
        ],
      },
      {
        state: 'unique',
        completeness: 'complete',
        target: idB,
        members: [
          { configId: providerConfig, checker: 'tsc', match: 'lexical' },
        ],
      },
    ] as unknown as CompilationInputs['coverage'][number][];
    const obligation = {
      id: 'obl-multi',
      consumerContextId: 'ctx-1',
      consumerConfigId: consumerConfig,
      targetConfigId: providerConfig,
      requestIds: ['req-2', 'req-1'],
      existence: {
        state: 'present',
        proof: { ruleOrObservation: 'module-resolution' },
      },
      structure: { state: 'required' },
    } as unknown as CompilationInputs['obligations'][number];
    const snapshot = {
      contexts: [context],
      obligations: [obligation],
      requests,
      resolutions,
      coverage,
    } as CompilationInputs;
    const candidate: CandidateBuildPlan = {
      configPaths: [consumerConfig, providerConfig],
      references: [{ from: consumerConfig, to: providerConfig }],
      schedules: [],
    };
    bindCompilationProjection(candidate, [
      {
        configPath: consumerConfig,
        primaryCheckerName: 'tsc',
        frameworkCapabilities: [],
        ownedFileNames: [],
        declarationReferences: new Set(),
        buildProjection: { dtsConfigPath: file('dts', 'consumer.json') },
        context: { checkerPresets: ['tsc'], extensions: ['.ts'] },
      } as never,
    ]);
    bindCurrentCompilationContexts(candidate, [context]);

    const projected = projectCompilationPrerequisite(
      snapshot,
      obligation,
      candidate,
    );
    expect(projected?.requests.map((entry) => entry.id)).toEqual([
      'req-1',
      'req-2',
    ]);
    expect(
      projected?.coverage.map((entry) => entry.target.lexicalPath),
    ).toEqual([firstTarget, secondTarget]);
    expect(
      projected?.targetIdentities.map((entry) => entry.lexicalPath),
    ).toEqual([firstTarget, secondTarget, firstTarget]);

    // Mutating snapshot arrays invalidates the cached index.
    requests.push({ id: 'req-3', origin } as never);
    resolutions.push({ requestId: 'req-3', target: idA } as never);
    const grown = projectCompilationPrerequisite(
      snapshot,
      { ...obligation, requestIds: ['req-3'] },
      candidate,
    );
    expect(grown?.requests.map((entry) => entry.id)).toEqual(['req-3']);
  });

  it('matches provider files through the Set index when ownedFileNames exceeds inline threshold', () => {
    const file = createFixturePathResolver(tmpdir());
    const owned = Array.from({ length: 20 }, (_, index) =>
      file('pkg', 'src', `f${index}.ts`),
    );
    const result = selectProviderIdentity({
      consumerProject: {
        checkerName: 'tsc',
        context: { checkerPresets: ['tsc'], extensions: ['.ts'] },
        ownedFileNames: [],
      },
      providerSourceFilePaths: [owned[19]!],
      targetProjects: [
        {
          checkerName: 'tsgo',
          context: { checkerPresets: ['tsgo'], extensions: ['.ts'] },
          ownedFileNames: owned,
        },
      ],
    });
    expect(result.kind).toBe('selected');

    const missing = selectProviderIdentity({
      consumerProject: {
        checkerName: 'tsc',
        context: { checkerPresets: ['tsc'], extensions: ['.ts'] },
        ownedFileNames: [],
      },
      providerSourceFilePaths: [file('pkg', 'src', 'absent.ts')],
      targetProjects: [
        {
          checkerName: 'tsgo',
          context: { checkerPresets: ['tsgo'], extensions: ['.ts'] },
          ownedFileNames: owned,
        },
      ],
    });
    expect(missing.kind).toBe('missing');
  });
});
