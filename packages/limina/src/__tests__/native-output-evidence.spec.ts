import { readAnalysisInput } from '#utils/analysis-input';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import {
  graphExecutionInputScope,
  retainContextExecutionInputs,
  retainGraphExecutionInputs,
} from '../core/analysis-cache/execution-inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { nativeContextInputReceipt } from '../core/analysis-cache/native-context-input-receipt';
import { nativeAnalysisEvidenceSchema } from '../core/analysis-cache/native-evidence-schema';
import {
  archiveProjectRowProof,
  packInvocationData,
  publishProjectRowPage,
} from '../core/analysis-cache/project-row-page';
import { archiveSourceAnalysis } from '../core/build-graph/archive-source-analysis';
import {
  effectiveNativeCollection,
  retainNativeAnalysis,
} from '../core/build-graph/native-analysis-evidence';
import {
  archivedNativeAnalysisEntry,
  ArchivedNativeSnapshot,
  requiresNativeObligationCheck,
} from '../core/build-graph/native-analysis-payload';
import { createGeneratedGraphPreparationState } from '../core/build-graph/prepare-state';
import type {
  DependencyAnalysisResult,
  PreparedTsconfigGraph,
} from '../core/build-graph/types';
import { createProjectDependencyCaches } from '../core/project-dependencies/cache';
import { NativeObservations } from '../core/project-dependencies/native-evidence-retention';
import { observedResolutionHost } from '../core/typescript-semantic/observed-resolution-host';
import type { NativeEvidenceContext } from '../domain/analysis/native-context';
import type {
  NativeCoverage,
  NativeFileIdentity,
  SourceConfigCoverageIndex,
} from '../domain/analysis/native-coverage';
import {
  NATIVE_EVIDENCE_VERSION,
  type NativeEvidenceSnapshot,
} from '../domain/analysis/native-evidence';
import {
  emptyNativeList,
  freezeNativeData,
  isPublishedNativeData,
} from '../domain/analysis/native-evidence-freeze';
import { collectIncrementalInputs } from '../typecheck/managed/incremental-inputs';

function outputObservation(
  config: string,
  run: NativeEvidenceSnapshot['run'] = 'completed',
): NativeEvidenceSnapshot {
  const sourceConfig = `${config}.source`;
  const context = freezeNativeData<NativeEvidenceContext>({
    id: 'output',
    epoch: 'epoch',
    collectionId: 'collection',
    inputs: {
      config,
      sourceConfig,
      typescriptVersion: ts.version,
      typescriptImplementation: 'typescript',
      toolchain: 'typescript',
      hostContract: 'filesystem',
      roots: 'roots',
      options: 'options',
      rawReferences: 'references',
      coverage: 'coverage',
      sourceVersion: 'current',
      compilationScope: 'output',
    },
    authority: {
      phase: 'locked',
      family: 'typescript',
      selectionEvidenceIds: ['selected'],
    },
  });
  const index = freezeNativeData<SourceConfigCoverageIndex>({
    inputVersion: 'current',
    universe: {
      id: 'source',
      inputVersion: 'current',
      revision: 'current',
      selectionEvidenceId: 'selected',
      scopeFingerprint: 'scope',
      sourceConfigIds: [sourceConfig],
      discovery: 'closed',
    },
    configurations: [],
  });
  const file = freezeNativeData<NativeFileIdentity>({
    lexicalPath: `${config}.d.ts`,
    physical: {
      state: 'verified',
      canonicalId: `${config}.d.ts`,
      evidenceId: 'target',
      inputVersion: 'current',
    },
  });
  const coverage = freezeNativeData<NativeCoverage>({
    target: file,
    universeId: index.universe.id,
    indexRevision: index.universe.revision,
    inputVersion: index.inputVersion,
    members: [],
    completeness: 'incomplete',
    gaps: ['source config failed'],
    state: 'unavailable',
  });
  return freezeNativeData<NativeEvidenceSnapshot>({
    version: NATIVE_EVIDENCE_VERSION,
    run,
    contexts: [context],
    coverageIndexes: [index],
    coverage: [coverage],
    requests: [
      {
        id: 'dependency',
        consumerContextId: context.id,
        origin: {
          source: 'typescript-observation',
          family: 'typescript',
          context,
        },
        channel: 'module',
        sourceFile: file,
        entry: { kind: 'source', file, position: 0 },
        specifier: './dependency',
        resolutionMode: null,
        predecessorId: null,
      },
    ],
    resolutions: [
      {
        requestId: 'dependency',
        state: 'resolved',
        target: file,
        rawRedirectEvidenceIds: emptyNativeList,
        compilerLoad: 'loaded',
        externalLibrary: false,
        evidenceIds: ['target'],
      },
    ],
    relations: [],
    traversal: [],
    obligations: [],
    completeness: [],
    failures: [],
  });
}

function analysis(): DependencyAnalysisResult {
  return { complete: true, facts: [], diagnostics: [] };
}

it.each([true, false])(
  'keeps the compilation check for an unqualified absence (bound proof = %s)',
  (bound) => {
    const config = '/workspace/output.json';
    const base = outputObservation(config);
    const snapshot = freezeNativeData<NativeEvidenceSnapshot>({
      ...base,
      obligations: [
        {
          id: 'obligation',
          consumerConfigId: config,
          consumerContextId: 'output',
          targetConfigId: null,
          rawReferenceFingerprint: 'references',
          requestIds: ['dependency'],
          existence: {
            state: 'absent',
            proof: {
              kind: 'audited-rule',
              contextId: bound ? 'output' : 'other-context',
              evidenceId: 'dependency',
              ruleOrObservation: 'test-rule',
            },
          },
          structure: { state: 'unknown', reason: 'no-proven-target' },
          artifact: { state: 'unknown', reason: 'no-proven-producer' },
        },
      ],
    });
    const result = analysis();
    retainContextExecutionInputs(snapshot, config, new EpochInputs());
    retainNativeAnalysis(result, snapshot, config);
    const entry = result.nativeEvidence![0]!;
    expect(requiresNativeObligationCheck(entry, new Set([config]))).toBe(
      !bound,
    );
    expect(requiresNativeObligationCheck(entry, new Set(['/other.json']))).toBe(
      false,
    );
    const read = vi.fn(() => snapshot);
    result.inactiveDeclarationRequests = ['dependency'];
    expect(
      effectiveNativeCollection(result, read, entry.collection)
        .compilationRelations,
    ).toBe('determined');
    expect(read).toHaveBeenCalledTimes(bound ? 0 : 1);
  },
);

it('publishes a stable immutable output proof with its original bindings', () => {
  const output = '/workspace/generated/output.json';
  const snapshot = outputObservation(output);
  const result = analysis();
  const epoch = new EpochInputs();
  retainContextExecutionInputs(snapshot, output, epoch);
  retainNativeAnalysis(result, snapshot, output);
  const entry = result.nativeEvidence![0]!;
  const graph = { dependencyAnalysis: result } as PreparedTsconfigGraph;

  const beforePublication = collectIncrementalInputs(graph, new Set([output]));
  expect(beforePublication.get(output)?.declarations.size).toBe(1);

  const published = entry.snapshot;
  const request = published.requests[0]!;
  const projection = entry.referenceProjection;
  expect(JSON.stringify(published)).toBe(JSON.stringify(snapshot));
  expect(nativeAnalysisEvidenceSchema.safeParse(entry).success).toBe(true);
  expect(isPublishedNativeData(request)).toBe(true);
  expect(published.coverageIndexes).toBe(snapshot.coverageIndexes);
  expect(published.coverage[0]).toBe(snapshot.coverage[0]);
  expect(request.origin.context).toBe(published.contexts[0]);
  expect(request.sourceFile).toBe(published.resolutions[0]!.target);
  expect(request.sourceFile).toBe(published.coverage[0]!.target);
  expect(published.resolutions[0]!.rawRedirectEvidenceIds).toBe(
    emptyNativeList,
  );
  expect(nativeContextInputReceipt(published)).toBe(
    nativeContextInputReceipt(snapshot),
  );
  expect(projection.observedRelations).toBe(published.relations);
  expect(collectIncrementalInputs(graph, new Set([output]))).toEqual(
    beforePublication,
  );
  expect(entry.snapshot.requests[0]).toBe(request);
  expect(entry.referenceProjection).toBe(projection);
});

it('reads incremental input proofs only for sources of the selected checker leaves', () => {
  const result = analysis();
  const scopes = ['/workspace/app.json', '/workspace/tests.json'].map(
    (config) => {
      const snapshot = outputObservation(config);
      retainContextExecutionInputs(snapshot, config, new EpochInputs());
      retainNativeAnalysis(result, snapshot, config);
      const archive = ArchivedNativeSnapshot.capture(snapshot, [])!;
      const entry = archivedNativeAnalysisEntry(
        archive,
        result.nativeEvidence!.at(-1)!.collection,
        snapshot,
      );
      return { config, entry, read: vi.spyOn(archive, 'readTransient') };
    },
  );
  result.nativeEvidence = scopes.map(({ entry }) => entry);
  const graph = { dependencyAnalysis: result } as PreparedTsconfigGraph;
  const [app, tests] = scopes;
  const inputs = collectIncrementalInputs(graph, new Set([tests!.config]));
  expect(inputs.get(tests!.config)?.declarations).toEqual(
    new Set([`${tests!.config}.d.ts`]),
  );
  expect(inputs.has(app!.config)).toBe(false);
  expect(app!.read).not.toHaveBeenCalled();
  expect(tests!.read).toHaveBeenCalledOnce();
});

it('keeps an exposed snapshot and an output with no receipt resident', () => {
  const output = '/workspace/generated/output.json';
  const snapshot = outputObservation(output, 'interrupted');
  const result = analysis();
  retainNativeAnalysis(result, snapshot, output);
  const exposed = result.nativeEvidence![0]!;
  expect(exposed.snapshot).toBe(snapshot);
  expect(exposed.collection.traversal).toBe('incomplete');
  const request = exposed.snapshot.requests[0];

  retainContextExecutionInputs(snapshot, output, new EpochInputs());
  retainNativeAnalysis(result, snapshot, output);
  expect(result.nativeEvidence).toEqual([exposed]);
  expect(exposed.snapshot.requests[0]).toBe(request);
});

it('validates the original output host reads before any proof is exposed', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'native-output-evidence-'));
  try {
    const output = path.join(directory, 'output.json');
    const missing = path.join(directory, 'input.d.ts');
    writeFileSync(output, '{}');
    const graphInputs = new EpochInputs();
    graphInputs.run(() =>
      readAnalysisInput(output, () => readFileSync(output, 'utf8')),
    );
    const outputInputs = new EpochInputs();
    const host = observedResolutionHost(ts, output);
    expect(outputInputs.run(() => host.fileExists(missing))).toBe(false);
    const snapshot = outputObservation(output);
    retainContextExecutionInputs(snapshot, output, outputInputs);
    const result = analysis();
    const graph = { dependencyAnalysis: result } as PreparedTsconfigGraph;
    retainNativeAnalysis(result, snapshot, output);
    retainGraphExecutionInputs(graph, graphInputs);

    const scope = graphExecutionInputScope(graph, new Set([output]), new Set());
    expect(scope.paths.has(missing)).toBe(true);
    expect(scope.hasAffectedOutput(new Set([missing]))).toBe(true);
    await scope.assertStable();
    writeFileSync(missing, 'export {};');
    await expect(scope.assertStable()).rejects.toThrow(AnalysisInputDriftError);
    await scope.assertStable(new Set([missing]));
    const published = result.nativeEvidence![0]!.snapshot;
    expect(nativeContextInputReceipt(published)?.inputs).toBe(outputInputs);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('restores a sealed Native proof with aliases borrowed by another immutable row', () => {
  const output = '/workspace/generated/declaration.json';
  const snapshot = outputObservation(output);
  const receipt = new EpochInputs();
  retainContextExecutionInputs(snapshot, output, receipt);
  const request = snapshot.requests[0]!;
  // The outside row has a frozen wrapper that was never branded as Native data.
  const outside = Object.freeze({
    fact: freezeNativeData({ entry: request.entry, origin: request.origin }),
  });
  const archive = ArchivedNativeSnapshot.capture(snapshot, [outside])!;
  expect(archive.read()).toBe(snapshot);
  const originalReceipt = nativeContextInputReceipt(snapshot);
  retainContextExecutionInputs(snapshot, output, new EpochInputs());
  expect(nativeContextInputReceipt(snapshot)).toBe(originalReceipt);

  const deref = vi
    .spyOn(WeakRef.prototype, 'deref')
    .mockReturnValueOnce(undefined);
  try {
    const reopened = archive.read();
    expect(reopened).not.toBe(snapshot);
    expect(reopened).toEqual(snapshot);
    expect(reopened.requests[0]!.entry).toBe(outside.fact.entry);
    expect(reopened.requests[0]!.origin).toBe(outside.fact.origin);
    expect(reopened.resolutions[0]!.target).toBe(request.sourceFile);
    expect(reopened.coverageIndexes).toBe(snapshot.coverageIndexes);
    expect(isPublishedNativeData(reopened.requests[0])).toBe(true);
    retainContextExecutionInputs(reopened, output, new EpochInputs());
    expect(nativeContextInputReceipt(reopened)).toBe(originalReceipt);
    expect(archive.read()).toBe(reopened);
  } finally {
    deref.mockRestore();
  }
});

it('keeps a proof resident once an observation consumer can retain any descendant', () => {
  const config = '/workspace/generated/declaration.json';
  const snapshot = outputObservation(config);
  retainContextExecutionInputs(snapshot, config, new EpochInputs());
  const observations = new NativeObservations();
  observations.retain(snapshot);
  const held = observations.values().next().value!.requests[0]!.entry;
  const capture = vi.fn(() => ArchivedNativeSnapshot.capture(snapshot, []));
  observations.archive(snapshot, capture);
  expect(capture).not.toHaveBeenCalled();
  expect(observations.values().next().value!.requests[0]!.entry).toBe(held);
});

it('keeps foreign and unbound observations in their original representation', () => {
  const config = '/workspace/generated/declaration.json';
  const snapshot = outputObservation(config);
  expect(ArchivedNativeSnapshot.capture(snapshot, [])).toBeUndefined();
  retainContextExecutionInputs(
    snapshot,
    '/workspace/foreign.json',
    new EpochInputs(),
  );
  expect(ArchivedNativeSnapshot.capture(snapshot, [])).toBeUndefined();

  const context = snapshot.contexts[0]!;
  const foreign = freezeNativeData<NativeEvidenceSnapshot>({
    ...snapshot,
    contexts: [
      {
        ...context,
        authority: {
          phase: 'locked',
          family: 'vue',
          selectionEvidenceIds: ['selected'],
        },
      },
    ],
  });
  retainContextExecutionInputs(foreign, config, new EpochInputs());
  expect(ArchivedNativeSnapshot.capture(foreign, [])).toBeUndefined();
});

it.each([true, false])(
  'publishes importer and proof aliases shared with a checker (mutable wrapper = %s)',
  (isMutable) => {
    const config = '/workspace/staged/output.json';
    const observed = outputObservation(config);
    const context = observed.contexts[0]!;
    const snapshot = freezeNativeData<NativeEvidenceSnapshot>({
      ...observed,
      contexts: [
        { ...context, inputs: { ...context.inputs, sourceConfig: config } },
      ],
    });
    const epoch = new EpochInputs();
    retainContextExecutionInputs(snapshot, config, epoch);
    const request = snapshot.requests[0]!;
    const evidence = freezeNativeData({
      requestId: request.id,
      origin: request.origin,
      coverage: snapshot.coverage[0]!,
      obligation: null,
    });
    const fact = Object.freeze({
      nativeEvidence: evidence,
      referenceRequirement: null,
      resolution: Object.freeze({ target: null, resolutionMode: undefined }),
      redirect: undefined,
    });
    const page = packInvocationData([snapshot, fact, fact]);
    const checkerEvidence = isMutable ? { ...evidence } : evidence;
    const state = createGeneratedGraphPreparationState('/workspace', {
      sourceConfigPathsByEntry: new Map(),
      solutions: new Map(),
      typeConfigs: new Map(),
      dependencyFacts: [
        {
          consumerConfigPath: config,
          nativeEvidence: checkerEvidence,
          importRecord: {
            domain: 'typescript',
            filePath: config,
            kind: 'static',
            line: 1,
            locator: { occurrence: 0, sourceStart: 0, sourceEnd: 1 },
            specifier: './dependency',
          },
          physicalTargetPath: null,
          physicalTargetProvenance: null,
          typeEvidenceKind: 'missing',
        },
      ],
    });
    const cache = new NativeAnalysisCache('archive');
    const caches = createProjectDependencyCaches(cache);
    caches.nativeObservations = new NativeObservations();
    caches.nativeObservations.retain(snapshot);
    retainNativeAnalysis(state.dependencyAnalysis, snapshot);
    vi.spyOn(cache, 'archiveNativeSnapshot').mockImplementation(
      (_locator, current, aliases) =>
        archiveProjectRowProof(page, current, {
          aliases,
          privateImporters: true,
        }),
    );
    expect(
      archiveSourceAnalysis(
        state,
        caches,
        new Map([
          [
            snapshot,
            {
              recordId: 'row',
              evidenceContextId: context.id,
              compilationObligationScope: 'generated-declaration-project-v1',
            },
          ],
        ]),
      ),
    ).toBe(1);
    expect(page.anchors[1]).toBe(0);
    const deref = vi
      .spyOn(WeakRef.prototype, 'deref')
      .mockReturnValueOnce(undefined);
    try {
      publishProjectRowPage(page);
      const published = page.anchors[0] as NativeEvidenceSnapshot;
      const reopened = page.anchors[1] as typeof fact;
      expect(published).toBe(
        state.dependencyAnalysis.nativeEvidence![0]!.snapshot,
      );
      expect(published).not.toBe(snapshot);
      expect(reopened).not.toBe(fact);
      if (!isMutable) expect(reopened.nativeEvidence).toBe(checkerEvidence);
      expect(reopened.nativeEvidence.origin).toBe(checkerEvidence.origin);
      expect(reopened.nativeEvidence.origin).toBe(
        published.requests[0]!.origin,
      );
      expect(Object.isFrozen(reopened.resolution)).toBe(true);
      expect(Object.hasOwn(reopened.resolution, 'resolutionMode')).toBe(true);
      expect(nativeContextInputReceipt(published)?.inputs).toBe(epoch);
      publishProjectRowPage(page);
      expect(page.anchors[1]).toBe(reopened);
    } finally {
      deref.mockRestore();
    }
  },
);
