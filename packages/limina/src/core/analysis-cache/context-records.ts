import { projectCacheResolved } from '#utils/workflow-notifications';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import { observeContextRestore } from '../analysis-profile';
import type {
  TypeScriptSemanticDependencyContext,
  TypeScriptSemanticProject,
} from '../typescript-semantic/contracts';
import type { DeclarationEntry } from '../typescript-semantic/declaration-closure';
import { createTypeScriptSemanticContextIdentity } from '../typescript-semantic/identity';
import { isAnalysisRecord, readAnalysisRecord } from './analysis-record-origin';
import { hasValidBoundedContext } from './bounded-context-validity';
import {
  type BoundedObservationPlan,
  planBoundedObservation,
} from './bounded-observation-plan';
import { createContextRecord, isCompleteImporter } from './context-capture';
import { currentContextReads } from './context-environment';
import {
  isCurrentContextShape,
  isCurrentContextShapeWithoutCoverage,
} from './context-shape';
import type {
  AnalysisSnapshot,
  ImporterRecord,
  InputDependency,
  NativeContextRecord,
  ProjectRecord,
  ResolutionRecord,
} from './contracts';
import { encodeData } from './data-codec';
import type { EpochInputReplay, EpochInputs } from './epoch-inputs';
import { nativeContextId } from './identity';
import type { NativeAnalysisCache } from './native-cache';
import { rebindNativeContextToCoverage } from './native-context-rebind';
import {
  type CacheDecisionReference,
  keepCacheDecision,
  recordCacheHit,
  recordCacheMiss,
} from './profile-decisions';
import { hasResolutionReceipt } from './resolution-queries';
import { restoredDependencyContext } from './restored-context';
import type { SemanticState } from './semantic-state';
import { isSameData } from './snapshot-records';
import { hasStoredNativeBindings } from './snapshot-schema';
import {
  observeTypeEnvironment,
  type TypeEnvironmentRecord,
} from './type-environment';

interface Candidate {
  record: NativeContextRecord;
  state: ProjectRecord;
  importers: [string, ImporterRecord][];
  queries: [string, ResolutionRecord][];
}

export interface NativeContextArchiveLocator {
  readonly recordId: string;
  readonly evidenceContextId: string;
}

type ContextMiss = (code: string, input?: InputDependency) => undefined;
function hasValidInputs(
  cache: NativeAnalysisCache,
  dependencies: InputDependency[],
  verified?: Set<InputDependency>,
): boolean {
  for (const dependency of dependencies) {
    if (verified?.has(dependency)) continue;
    if (!cache.inputs.valid(dependency)) return false;
    verified?.add(dependency);
  }
  return true;
}
function isSerializableProject(
  project: NativeContextRecord['project'],
): boolean {
  try {
    encodeData(project);
    return true;
  } catch {
    return false;
  }
}
function retainContext(
  previous: NativeContextRecord | undefined,
  record: NativeContextRecord,
): NativeContextRecord {
  return isSameData(previous, record) ? previous! : record;
}
function qualifiedImporter(
  cache: NativeAnalysisCache,
  key: string,
  item: ImporterRecord,
  verified: Set<InputDependency>,
): [string, ImporterRecord] | undefined {
  return isCompleteImporter(item) &&
    hasValidInputs(cache, item.dependencies, verified)
    ? [key, item]
    : undefined;
}
function qualifiedQuery(
  cache: NativeAnalysisCache,
  key: string,
  item: ResolutionRecord,
  verified: Set<InputDependency>,
): [string, ResolutionRecord] | undefined {
  return item.coverage === 'complete' &&
    hasResolutionReceipt(item) &&
    hasValidInputs(cache, item.dependencies, verified)
    ? [key, item]
    : undefined;
}
function currentImporter(
  cache: NativeAnalysisCache,
  key: string,
  previous: AnalysisSnapshot | undefined,
  verified: Set<InputDependency>,
): [string, ImporterRecord] | undefined {
  const current = cache.borrowedProjectRecords.importers[key];
  if (
    current === undefined &&
    (cache.invalidation.semanticDirty.has(key) ||
      cache.invalidation.syntaxDirty.has(key))
  )
    return undefined;
  const item = current ?? readAnalysisRecord(previous?.importers, key);
  return item === undefined
    ? undefined
    : qualifiedImporter(cache, key, item, verified);
}
function currentQuery(
  cache: NativeAnalysisCache,
  key: string,
  previous: AnalysisSnapshot | undefined,
  verified: Set<InputDependency>,
): [string, ResolutionRecord] | undefined {
  const current = cache.borrowedProjectRecords.queries[key];
  if (current === undefined && cache.invalidation.resolutionDirty.has(key))
    return undefined;
  const item = current ?? readAnalysisRecord(previous?.queries, key);
  return item === undefined
    ? undefined
    : qualifiedQuery(cache, key, item, verified);
}
function preferred<T>(
  current: Record<string, T>,
  previous: Record<string, T> | undefined,
  key: string,
): T | undefined {
  return current[key] ?? readAnalysisRecord(previous, key);
}
function candidateFor(
  cache: NativeAnalysisCache,
  id: string,
): Candidate | string {
  if (
    cache.borrowedProjectRecords.contexts[id] === undefined &&
    cache.invalidation.contextDirty.has(id)
  )
    return 'context-dirty';
  const record = preferred(
    cache.borrowedProjectRecords.contexts,
    cache.previous?.contexts,
    id,
  );
  if (record === undefined) return 'context-record-absent';
  const state = preferred(
    cache.borrowedProjectRecords.projects,
    cache.previous?.projects,
    id,
  );
  return state === undefined || !record.complete
    ? 'context-record-incomplete'
    : completeCandidate(cache, { record, state }, cache.previous);
}
function completeCandidate(
  cache: NativeAnalysisCache,
  { record, state }: Pick<Candidate, 'record' | 'state'>,
  previous: AnalysisSnapshot | undefined,
): Candidate | string {
  const verified = new Set<InputDependency>();
  const importers = Object.values(record.sources)
    .filter((key): key is string => key !== null)
    .map((key) => currentImporter(cache, key, previous, verified));
  const queries = record.queryIds.map((key) =>
    currentQuery(cache, key, previous, verified),
  );
  const hasMissingImporter = importers.includes(undefined);
  const hasMissingQuery = queries.includes(undefined);
  if (hasMissingImporter || hasMissingQuery)
    return hasMissingImporter
      ? 'context-importer-unqualified'
      : 'context-resolution-unqualified';
  return {
    record,
    state,
    importers: importers as [string, ImporterRecord][],
    queries: queries as [string, ResolutionRecord][],
  };
}

function hasQualifiedBindings(
  previous: AnalysisSnapshot | undefined,
  id: string,
  { record, state, importers, queries }: Candidate,
): boolean {
  if (
    previous !== undefined &&
    hasStoredNativeBindings(previous) &&
    isAnalysisRecord(previous.contexts, id, record) &&
    isAnalysisRecord(previous.projects, id, state) &&
    importers.every(([key, item]) =>
      isAnalysisRecord(previous.importers, key, item),
    ) &&
    queries.every(([key, item]) =>
      isAnalysisRecord(previous.queries, key, item),
    )
  )
    return true;
  return hasValidBoundedContext(record, Object.fromEntries(importers), {
    project: state,
    contextId: id,
    queries: Object.fromEntries(queries),
  });
}

function qualifiedContextReads(options: {
  cache: NativeAnalysisCache;
  project: TypeScriptSemanticProject;
  id: string;
  candidate: Candidate;
  replay: EpochInputReplay | undefined;
  miss?: ContextMiss;
}): { reads: EpochInputs; candidate: Candidate } | undefined {
  const { cache, project, id, candidate, replay, miss } = options;
  const stale = candidate.record.dependencies.find(
    (dependency) => !cache.inputs.valid(dependency),
  );
  if (stale !== undefined) return miss?.('context-input-stale', stale);
  const hasExactShape = isCurrentContextShape(project, candidate);
  if (
    !hasExactShape &&
    !isCurrentContextShapeWithoutCoverage(project, candidate)
  )
    return miss?.('context-shape-changed');
  const reads = currentContextReads(cache, project, candidate, replay);
  if (reads === undefined)
    return miss?.('context-environment-or-compiler-reads-changed');
  if (!hasQualifiedBindings(cache.previous, id, candidate))
    return miss?.('context-inventory-binding-invalid');
  if (hasExactShape) return { reads, candidate };
  const rebound = rebindNativeContextToCoverage(candidate, project, id);
  return rebound === undefined
    ? miss?.('context-shape-changed')
    : { reads, candidate: rebound };
}

export class NativeContextRecords {
  readonly #cache: NativeAnalysisCache;
  readonly #revoked = new Set<string>();
  readonly #compilerInputs = new Map<string, Map<string, InputDependency>>();
  readonly #environments = new Map<string, TypeEnvironmentRecord>();
  readonly #restored = new Map<
    string,
    {
      id: string;
      context: TypeScriptSemanticDependencyContext;
      adoption?: CacheDecisionReference;
    }
  >();
  constructor(cache: NativeAnalysisCache) {
    this.#cache = cache;
  }
  #compilerDependencies(id: string): Iterable<InputDependency> {
    return this.#compilerInputs.get(id)?.values() ?? [];
  }
  #restoreNew(
    project: TypeScriptSemanticProject,
    identity: string,
    replay: EpochInputReplay | undefined,
    miss: ContextMiss,
  ): TypeScriptSemanticDependencyContext | undefined {
    const id = nativeContextId(project);
    if (
      this.#cache.borrowedProjectRecords.contexts[id] === undefined &&
      this.#revoked.has(id)
    )
      return miss('context-revoked');
    const candidate = candidateFor(this.#cache, id);
    if (typeof candidate === 'string') return miss(candidate);
    const qualified = qualifiedContextReads({
      cache: this.#cache,
      project,
      id,
      candidate,
      replay,
      miss,
    });
    if (qualified === undefined) return undefined;
    this.#cache.epoch.append(qualified.reads);
    return this.#adopt(project, identity, qualified.candidate);
  }
  #adopt(
    project: TypeScriptSemanticProject,
    identity: string,
    candidate: Candidate,
  ): TypeScriptSemanticDependencyContext {
    const cache = this.#cache;
    const id = nativeContextId(project);
    const isInMemory = cache.hasCurrentContextRecord(id, candidate.record);
    for (const [key, item] of candidate.importers)
      cache.writeProjectRecord('importers', key, item);
    for (const [key, query] of candidate.queries)
      cache.restoreQuery(key, query);
    cache.writeProjectRecord('projects', id, candidate.state);
    cache.writeProjectRecord('contexts', id, candidate.record);
    adoptSyntax(cache, candidate.record);
    cache.inputs.consume(candidate.record.dependencies);
    cache.inputs.consumeNative();
    cache.increment('restoredContexts');
    cache.increment(`environment-${candidate.record.environment.evidence}`);
    const context = restoredDependencyContext(
      identity,
      candidate.record,
      cache.borrowedProjectRecords.importers,
      cache,
    );
    const adoption = keepCacheDecision(
      recordCacheHit(
        'native-context',
        isInMemory ? 'invocation-memory' : cache.previousOrigin,
        project.sourceConfigPath ?? project.configPath,
      ),
    );
    const evidence = candidate.record.native?.snapshot.contexts[0]?.id;
    if (evidence === undefined || !cache.hasArchivedContext(id, evidence))
      this.#restored.set(identity, { id, context, adoption });
    if (
      !isInMemory &&
      evidence !== undefined &&
      cache.previousOrigin === 'prior-disk'
    )
      projectCacheResolved(project.configPath, evidence);
    return context;
  }
  #restore(
    project: TypeScriptSemanticProject,
    replay: EpochInputReplay | undefined,
    onMiss: ((decision: string) => void) | undefined,
  ): TypeScriptSemanticDependencyContext | undefined {
    const cache = this.#cache;
    const file = project.sourceConfigPath ?? project.configPath;
    const miss = (code: string, input?: InputDependency): undefined => {
      const observation =
        input === undefined
          ? undefined
          : (cache.inputs.records[input.inputId] ??
            cache.inputs.previous[input.inputId]);
      const decision = recordCacheMiss('native-context', code, {
        file,
        absent: code === 'context-record-absent' || undefined,
        bypassed:
          ['unsupported-native-context', 'executable-native-context'].includes(
            code,
          ) || undefined,
        input:
          observation === undefined
            ? undefined
            : { kind: observation.kind, file: observation.path },
        basis: cache.snapshotDecision,
      });
      if (decision !== undefined) onMiss?.(decision);
    };
    const checks = [
      [cache.supports(project, ts), 'unsupported-native-context'],
      [cache.hasReusableFacts(project), 'executable-native-context'],
    ] as const;
    const incompatible = checks.find(([isQualified]) => !isQualified);
    if (incompatible !== undefined) return miss(incompatible[1]);
    if (cache.inputs.toolchainChanged) return miss('toolchain-input-changed');
    const identity = createTypeScriptSemanticContextIdentity(project);
    const memoized = this.#restored.get(identity);
    if (memoized !== undefined) {
      recordCacheHit(
        'native-context',
        'invocation-memory',
        file,
        memoized.adoption,
      );
      return memoized.context;
    }
    return this.#restoreNew(project, identity, replay, miss);
  }

  plan(project: TypeScriptSemanticProject): BoundedObservationPlan | undefined {
    const id = nativeContextId(project);
    return this.#revoked.has(id) ||
      this.#cache.borrowedProjectRecords.contexts[id] !== undefined
      ? undefined
      : planBoundedObservation(this.#cache, project);
  }
  releaseRestored(id: string): void {
    for (const [identity, restored] of this.#restored)
      if (restored.id === id) this.#restored.delete(identity);
  }
  evict(id: string): void {
    this.#revoked.add(id);
    this.releaseRestored(id);
    this.#compilerInputs.delete(id);
    this.#environments.delete(id);
  }
  begin(project: TypeScriptSemanticProject): void {
    const id = nativeContextId(project);
    this.#compilerInputs.set(id, new Map());
    const environment = observeTypeEnvironment(project, this.#cache.inputs);
    if (environment.evidence === 'unknown')
      this.#cache.fallback('type-environment-unknown');
    this.#environments.set(id, environment);
  }
  observe(
    project: TypeScriptSemanticProject,
    dependency: InputDependency,
  ): void {
    this.#compilerInputs
      .get(nativeContextId(project))
      ?.set(dependency.inputId, dependency);
  }
  environment(id: string): TypeEnvironmentRecord | undefined {
    return this.#environments.get(id);
  }
  capture(
    project: TypeScriptSemanticProject,
    state: SemanticState,
    observation: { isComplete: boolean; entries: DeclarationEntry[] },
  ): void {
    const id = nativeContextId(project);
    const record = createContextRecord({
      typeEntries: observation.entries,
      cache: this.#cache,
      project,
      state,
      compilerInputs: this.#compilerDependencies(id),
    });
    record.complete = [record.complete, observation.isComplete].every(Boolean);
    if (!isSerializableProject(record.project)) {
      this.#cache.fallback('executable-native-options');
      return;
    }
    const previous = readAnalysisRecord(this.#cache.previous?.contexts, id);
    this.#cache.writeProjectRecord(
      'contexts',
      id,
      retainContext(previous, record),
    );
  }

  borrowCurrent(
    project: TypeScriptSemanticProject,
    locator: NativeContextArchiveLocator,
    replay: EpochInputReplay | undefined,
  ): TypeScriptSemanticDependencyContext | undefined {
    const cache = this.#cache;
    const id = nativeContextId(project);
    if (
      id !== locator.recordId ||
      cache.inputs.toolchainChanged ||
      !cache.hasArchivedContext(id, locator.evidenceContextId)
    )
      return undefined;
    const { contexts, projects, importers } = cache.borrowedProjectRecords;
    const record = contexts[id];
    const state = projects[id];
    if (
      state === undefined ||
      !record?.complete ||
      record.native?.snapshot.contexts[0]?.id !== locator.evidenceContextId ||
      !cache.supports(project, ts) ||
      !cache.hasReusableFacts(project)
    )
      return undefined;
    const candidate = completeCandidate(cache, { record, state }, undefined);
    if (typeof candidate === 'string') return undefined;
    const qualified = qualifiedContextReads({
      cache,
      project,
      id,
      candidate,
      replay,
    });
    if (qualified === undefined || qualified.candidate.record !== record)
      return undefined;
    cache.epoch.append(qualified.reads);
    return restoredDependencyContext(
      createTypeScriptSemanticContextIdentity(project),
      record,
      importers,
      cache,
      { skipExecutionInputs: true },
    );
  }

  restore(
    project: TypeScriptSemanticProject,
    replay?: EpochInputReplay,
    onMiss?: (decision: string) => void,
  ): TypeScriptSemanticDependencyContext | undefined {
    const observer = currentProfile();
    if (observer === undefined) return this.#restore(project, replay, onMiss);
    const binding = project.analysisBinding;
    return observeContextRestore(
      observer,
      'native-context-restore',
      () => this.#restore(project, replay, onMiss),
      {
        configPath: project.sourceConfigPath ?? project.configPath,
        checker: binding?.checker.replace(/:output$/u, '') ?? 'tsc',
        provider: 'typescript',
        role: binding?.checker.endsWith(':output')
          ? 'output-projection'
          : (binding?.phase ?? 'dependency'),
      },
    );
  }
}

function adoptSyntax(
  cache: NativeAnalysisCache,
  record: NativeContextRecord,
): void {
  const witnesses = record.native?.inventory.syntax ?? [];
  for (const witness of witnesses) {
    const syntax = previousSyntax(cache, witness.file);
    if (syntax !== undefined) cache.retainSyntax(syntax, witness.fingerprint);
  }
}
function previousSyntax(cache: NativeAnalysisCache, file: string) {
  return readAnalysisRecord(cache.previous?.files, file);
}
