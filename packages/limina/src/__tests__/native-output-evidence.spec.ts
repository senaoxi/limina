import { readAnalysisInput } from '#utils/analysis-input';
import { workflowMode } from '#utils/workflow-mode';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { EvidenceScope } from '../core/analysis-cache/evidence-scope';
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
  unpackProjectRows,
} from '../core/analysis-cache/project-row-page';
import { archiveSourceAnalysis } from '../core/build-graph/archive-source-analysis';
import { EvidenceReader } from '../core/build-graph/evidence-reader';
import {
  effectiveNativeCollection,
  retainNativeAnalysis,
} from '../core/build-graph/native-analysis-evidence';
import {
  archivedNativeAnalysisEntry,
  ArchivedNativeSnapshot,
  nativeAnalysisContexts,
  nativeAnalysisInputReceipt,
  nativeQueries,
  requiresNativeObligationCheck,
} from '../core/build-graph/native-analysis-payload';
import { createGeneratedGraphPreparationState } from '../core/build-graph/prepare-state';
import type {
  DependencyAnalysisResult,
  PreparedTsconfigGraph,
} from '../core/build-graph/types';
import { createProjectDependencyCaches } from '../core/project-dependencies/cache';
import { NativeObservations } from '../core/project-dependencies/native-evidence-retention';
import { compilerFileKey } from '../core/typescript-semantic/compiler-coverage';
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
import { LiminaPreflightManager } from '../preflight/manager';
import { collectIncrementalInputs } from '../typecheck/managed/incremental-inputs';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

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

it.runIf(workflowMode() === 'active')(
  'drains a reserved output query after disposal and refuses later reads',
  async () => {
    const config = compilerFileKey('output.json');
    const snapshot = outputObservation(config);
    const result = analysis();
    const scope = new EvidenceScope();
    const reader = new EvidenceReader();
    try {
      const page = reader.register('output', snapshot);
      retainContextExecutionInputs(snapshot, config, new EpochInputs());
      scope.run(() => retainNativeAnalysis(result, snapshot, config));
      const entry = result.nativeEvidence![0]!;
      const request = { purpose: 'execution' as const, pages: [page] };
      const controller = new AbortController();
      const cancelled = await reader.reserveAndVerifyPages({
        ...request,
        signal: controller.signal,
      });
      controller.abort();
      expect(() => reader.withSyncEvidence(cancelled, () => true)).toThrow();
      const held = await reader.reserveAndVerifyPages(request);
      scope.dispose();
      const isAccepted = reader.withSyncEvidence(held, (view) => {
        const inputs = nativeQueries.incrementalInputs(entry, page.contextId);
        expect(inputs.declarations).toEqual([`${config}.d.ts`]);
        return view.matches(page, entry);
      });
      expect(isAccepted).toBe(true);
      await expect(reader.reserveAndVerifyPages(request)).rejects.toThrow(
        /closed/iu,
      );
      expect(() =>
        nativeQueries.incrementalInputs(entry, page.contextId),
      ).toThrow(/scope/iu);
    } finally {
      scope.dispose();
    }
  },
);

it('keeps publication local to the validated objects without changing their data', () => {
  const data = { roots: ['a.ts'] };
  const published = freezeNativeData(data);
  for (const value of [published, published.roots]) {
    expect(isPublishedNativeData(value)).toBe(true);
    expect(freezeNativeData(value)).toBe(value);
    expect(Object.isFrozen(value)).toBe(true);
    expect(isPublishedNativeData(new Proxy(value, {}))).toBe(false);
    expect(isPublishedNativeData(Object.create(value))).toBe(false);
    const copy = Object.defineProperties(
      {},
      Object.getOwnPropertyDescriptors<object>(value),
    );
    expect(isPublishedNativeData(Object.freeze(copy))).toBe(false);
    const reopened = deserialize(serialize(value));
    expect(isPublishedNativeData(reopened)).toBe(false);
  }
  expect(Object.getPrototypeOf(published)).toBe(Object.prototype);
  expect(Object.getPrototypeOf(published.roots)).toBe(Array.prototype);
  const plain = Object.freeze({ roots: Object.freeze(data.roots) });
  expect(serialize(published)).toEqual(serialize(plain));
});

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

  if (!('snapshot' in entry)) {
    expect(entry).not.toHaveProperty('referenceProjection');
    expect(nativeAnalysisContexts(entry)).toBe(snapshot.contexts);
    expect(nativeAnalysisInputReceipt(entry)).toBe(
      nativeContextInputReceipt(snapshot),
    );
    expect(collectIncrementalInputs(graph, new Set([output]))).toEqual(
      beforePublication,
    );
    return;
  }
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
  if (workflowMode() === 'active') expect(tests!.read).not.toHaveBeenCalled();
  else expect(tests!.read).toHaveBeenCalledOnce();
});

it('keeps an exposed snapshot and an output with no receipt resident', () => {
  const output = '/workspace/generated/output.json';
  const snapshot = outputObservation(output, 'interrupted');
  const result = analysis();
  retainNativeAnalysis(result, snapshot, output);
  const exposed = result.nativeEvidence![0]!;
  expect(nativeAnalysisContexts(exposed)).toBe(snapshot.contexts);
  expect(exposed.collection.traversal).toBe('incomplete');
  if (workflowMode() === 'active')
    expect(exposed).not.toHaveProperty('snapshot');

  retainContextExecutionInputs(snapshot, output, new EpochInputs());
  retainNativeAnalysis(result, snapshot, output);
  expect(result.nativeEvidence).toEqual([exposed]);
  expect(result.nativeEvidence![0]).toBe(exposed);
});

it('keeps each issued receipt when a cache replay reuses the same proof', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'native-receipt-'));
  try {
    const config = path.join(directory, 'tsconfig.json');
    const missing = path.join(directory, 'missing.ts');
    const proof = outputObservation(config);
    const inputs = new EpochInputs();
    const host = observedResolutionHost(ts, config);
    expect(inputs.run(() => host.fileExists(missing))).toBe(false);
    const first = analysis();
    retainContextExecutionInputs(proof, config, inputs);
    retainNativeAnalysis(first, proof);
    const replay = analysis();
    const fresh = new EpochInputs();
    retainContextExecutionInputs(proof, config, fresh);
    retainNativeAnalysis(replay, proof);
    expect(nativeAnalysisInputReceipt(replay.nativeEvidence![0]!)?.inputs).toBe(
      fresh,
    );
    const issued = nativeAnalysisInputReceipt(first.nativeEvidence![0]!)!;
    expect(issued.inputs).toBe(inputs);
    await issued.inputs.assertStable();
    writeFileSync(missing, 'export {};');
    await expect(issued.inputs.assertStable()).rejects.toThrow(
      AnalysisInputDriftError,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
    expect(nativeAnalysisInputReceipt(result.nativeEvidence![0]!)?.inputs).toBe(
      outputInputs,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('retains physical input observations for an equivalent output leaf', async () => {
  const fixture = await createSemanticRepairFixture({
    'package.json': JSON.stringify({
      name: 'output-proof',
      private: true,
      type: 'module',
    }),
    'pnpm-workspace.yaml': 'packages:\n  - .\n',
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        incremental: true,
        declaration: true,
        strict: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2020',
        rootDir: './src',
        lib: ['ES2020'],
        libReplacement: false,
        types: [],
        typeRoots: [],
      },
      files: ['src/a.ts', 'src/b.ts'],
      liminaOptions: {
        outputs: { target: 'ES2020', rootDir: './src', outDir: './dist' },
      },
    }),
    'src/a.ts': 'export { value } from "./b.js";',
    'src/b.ts': 'export const value = 1;',
  });
  const manager = new LiminaPreflightManager({
    analysisCache: false,
    config: withFixtureGovernanceRoot({
      rootDir: fixture.path(),
      configPath: fixture.path('limina.config.mjs'),
      scope: { checkers: { tsc: { include: ['tsconfig.json'] } } },
    }),
  });
  try {
    const graph = await manager.ensureGeneratedGraph();
    const receipt = graph.outputProjections![0]!;
    expect(receipt.equivalence).toBeDefined();
    expect(receipt.contextId).toBeNull();
    if (workflowMode() === 'active') {
      graph.outputProjections = [{ ...receipt }];
      await expect(
        manager.ensureGeneratedArtifactsMaterialized(),
      ).rejects.toThrow(/evidence is incomplete before materialization/u);
      expect(existsSync(fixture.path('.limina/manifest.json'))).toBe(false);
      graph.outputProjections = [receipt];
    }
    await manager.ensureGeneratedArtifactsMaterialized();
    const source = fixture.path('src/b.ts');
    const scope = graphExecutionInputScope(graph, new Set(), {
      paths: new Set(),
      executedConfigs: new Set([receipt.generatedConfig]),
    });
    expect(scope.paths.has(source)).toBe(true);
    await scope.assertStable();
    writeFileSync(source, 'export const value = 200;');
    await expect(scope.assertStable()).rejects.toThrow(AnalysisInputDriftError);
  } finally {
    manager.dispose();
    await fixture.cleanup();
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
  observations.markPublished(snapshot);
  const capture = vi.fn(() => ArchivedNativeSnapshot.capture(snapshot, []));
  observations.archive(snapshot, capture);
  expect(capture).not.toHaveBeenCalled();
  expect(observations.contexts().next().value).toBe(snapshot.contexts[0]);
  expect(observations).not.toHaveProperty('retainedValues');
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

it('replays shifted and changed dependency identities through sealed proof publication', () => {
  const dependencies = Array.from({ length: 257 }, (_, n) =>
    Object.freeze({ inputId: String(n), expectedVersion: 'v1' }),
  );
  const changed = [...dependencies];
  changed[137] = Object.freeze({ ...changed[137]! });
  const views = [dependencies, dependencies.slice(1), changed];
  const pages = views.map((view, index) => {
    const config = compilerFileKey(`output-${index}.json`);
    const snapshot = outputObservation(config);
    retainContextExecutionInputs(snapshot, config, new EpochInputs());
    const page = packInvocationData([snapshot, ...view]);
    expect(
      archiveProjectRowProof(page, snapshot, { privateImporters: true }),
    ).toBeDefined();
    return { page, snapshot, view };
  });
  for (const { page, snapshot, view } of pages) {
    for (const isPublic of [false, true]) {
      if (isPublic) publishProjectRowPage(page);
      expect(
        archiveProjectRowProof(page, snapshot, { privateImporters: true }),
      ).toBeUndefined();
      const [restored, ...records] = unpackProjectRows(page, true);
      expect(restored).toBe(snapshot);
      expect(records).toHaveLength(view.length);
      for (const [index, dependency] of view.entries())
        expect(records[index]).toBe(dependency);
    }
  }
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
      expect(published.contexts[0]).toBe(
        nativeAnalysisContexts(state.dependencyAnalysis.nativeEvidence![0]!)[0],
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

it('restores physical inputs for the generated output before a real build', async () => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'native-output-cache-'));
  const root = realpathSync.native(temporary);
  const file = createFixturePathResolver(root);
  const write = (name: string, value: unknown) => {
    const target = file(name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(
      target,
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  };
  const resolve = createRequire(import.meta.url);
  const execute = promisify(execFile);
  const source = file('packages/a/tsconfig.json');
  const library = file('node_modules/@typescript/lib-es2020/index.d.ts');
  const emitted = file('packages/a/dist/index.d.ts');
  const url = (name: string) =>
    JSON.stringify(new URL(`../${name}.ts`, import.meta.url).href);
  try {
    write('package.json', {
      name: 'output-cache',
      private: true,
      type: 'module',
      packageManager: 'pnpm@12.10.1',
    });
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    write(
      'pnpm-lock.yaml',
      "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/a: {}\n",
    );
    write('node_modules/.modules.yaml', 'packageManager: pnpm@12.10.1\n');
    symlinkSync(
      path.dirname(resolve.resolve('typescript/package.json')),
      file('node_modules/typescript'),
      'junction',
    );
    write(
      'limina.config.mjs',
      'export default {scope:{checkers:{tsc:{include:["tsconfig.json"]}}}};',
    );
    write('tsconfig.json', {
      files: [],
      references: [{ path: './packages/a' }],
    });
    write('packages/a/package.json', {
      name: '@fixture/a',
      private: true,
      type: 'module',
    });
    write('packages/a/tsconfig.json', {
      files: ['src/index.ts'],
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES5',
        strict: true,
        types: [],
        libReplacement: true,
      },
      liminaOptions: {
        outputs: { target: 'ES2020', rootDir: 'src', outDir: 'dist' },
      },
    });
    write('packages/a/src/index.ts', 'export const value = outputOnlyValue;');
    write('node_modules/@typescript/lib-es2020/package.json', {
      name: '@typescript/lib-es2020',
      version: '1.0.0',
      types: 'index.d.ts',
    });
    write(
      'node_modules/@typescript/lib-es2020/index.d.ts',
      '/// <reference lib="es2019" />\ndeclare const outputOnlyValue: "initial";',
    );
    write(
      'runner.mjs',
      `
import { writeFileSync } from 'node:fs';
import { loadConfig } from ${url('config/loader')};
import {nativeAnalysisContexts} from ${url('core/build-graph/native-analysis-payload')};
import { LiminaPreflightManager } from ${url('preflight/manager')};
import { runBuildImpl } from ${url('typecheck/build/runner')};
import { ExecutionAdmission } from ${url('typecheck/admission/execution-admission')};
import {channel} from 'node:diagnostics_channel';
const events = [];
const workflow = channel('limina.workflow.lifecycle');
const observe = event => events.push({
  ...event, immutable: Object.isFrozen(event) && !Reflect.set(event,'stage','changed'),
});
workflow.subscribe(observe);
const config = await loadConfig({configPath: ${JSON.stringify(file('limina.config.mjs'))}});
const preflight = new LiminaPreflightManager({config, analysisCache: true});
const source = ${JSON.stringify(source)};
try {
  await preflight.ensureGeneratedArtifactsMaterialized();
  const graph = await preflight.ensureGeneratedGraph();
  const target = graph.configToOutputBuild.get('tsc').get(source).path;
  const context = graph.dependencyAnalysis.nativeEvidence
    .flatMap(nativeAnalysisContexts)
    .find(entry => entry.inputs.config === target);
  workflow.unsubscribe(observe);
  let build;
  if (process.argv[2] === 'drift') {
    let changed = false;
    const assertPermit = ExecutionAdmission.prototype.assertPermit;
    ExecutionAdmission.prototype.assertPermit = function(permit, target, stage) {
      if (!changed && stage === 'launch') {
        changed = true;
        writeFileSync(${JSON.stringify(library)},
          '/// <reference lib="es2019" />\\ndeclare const outputOnlyValue: "changed";');
      }
      return assertPermit.call(this, permit, target, stage);
    };
    const {passed, failureKind, targetResults} = await runBuildImpl({
      config, preflight, configPath: source, cwd: process.cwd(), clearScreen: false,
      report: {defer: true},
    });
    build = {changed, passed, failureKind, compiled: targetResults?.length ?? 0};
  } else {
    await preflight.publishAnalysisCache();
  }
  console.log(JSON.stringify({contextId: context?.id, build, events}));
} finally { preflight.dispose(); }`,
    );
    const run = async (mode: string) => {
      const result = await execute(
        process.execPath,
        [
          '--import',
          pathToFileURL(resolve.resolve('tsx')).href,
          file('runner.mjs'),
          mode,
        ],
        { cwd: root, timeout: 30_000 },
      );
      return JSON.parse(result.stdout.trim().split('\n').at(-1)!);
    };
    const cold = await run('cold');
    expect(cold.contextId).toEqual(expect.any(String));
    const warm = await run('drift');
    expect(warm.contextId).toBe(cold.contextId);
    if (workflowMode() === 'active') {
      for (const run of [cold, warm]) {
        const events: { stage: string; immutable: boolean }[] = run.events;
        expect(events.every((event) => event.immutable)).toBe(true);
        expect(
          events
            .filter((event) => event.stage !== 'projectCacheResolved')
            .map((event) => event.stage),
        ).toEqual([
          'configResolved',
          'buildStart',
          'analysisStart',
          'buildEnd',
        ]);
      }
      expect(cold.events).not.toContainEqual(
        expect.objectContaining({ stage: 'projectCacheResolved' }),
      );
      expect(warm.events).toContainEqual(
        expect.objectContaining({
          stage: 'projectCacheResolved',
          configPath: source,
        }),
      );
    }
    expect(warm.build).toEqual({
      changed: true,
      passed: false,
      failureKind: 'execution-admission',
      compiled: 0,
    });
    expect(existsSync(emitted)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
