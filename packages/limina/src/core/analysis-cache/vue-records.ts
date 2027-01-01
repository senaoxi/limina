import type { VueProjectSemanticIdentity } from '#checkers';
import { clonePlainValue } from '#utils/values';
import { projectCacheResolved } from '#utils/workflow-notifications';
import { currentProfile } from '../../application/analysis/observability';
import { observeContextRestore } from '../analysis-profile';
import type { ImportRecord } from '../import-analysis/records';
import { vueProfileConfigPath } from '../vue-semantic/output-identity';
import { readAnalysisRecord } from './analysis-record-origin';
import type { NativeAnalysisCache } from './native-cache';
import {
  type CacheDecisionReference,
  keepCacheDecision,
  recordCacheHit,
  recordCacheMiss,
} from './profile-decisions';
import { QueryTrace } from './query-trace';
import { analysisRecordEntries } from './record-iteration';
import type {
  VueContextRecord,
  VueQuery,
  VueQueryKind,
  VueQueryResults,
} from './vue-contracts';
import {
  appendVueExecutionInputs,
  bindVueExecutionInputs,
  retainVueExecutionInputs,
} from './vue-execution-inputs';
import {
  hasVueOccurrenceResolution,
  matchCompilerSourceRecord,
  type VueGraphFactReader,
  VueGraphFacts,
  vueQueryKey,
  vueResolutionRequest,
} from './vue-graph-facts';
import { isVueAnalysisSupported, vueModuleContextId } from './vue-identity';
import type { VueInputTrace } from './vue-inputs';
import { VueAnalysisMemo } from './vue-memo';
import { vueRecordRejection, VueRecordState } from './vue-record-state';
import { parseVueQuery } from './vue-schema';
import { observeVueTools } from './vue-toolchain-inputs';

export class VueAnalysisRecords {
  readonly #states = new Map<string, VueRecordState>();
  readonly #afterCapture = new Map<
    string,
    ((record: VueContextRecord) => void)[]
  >();
  readonly #qualified = new Set<string>();
  readonly #invalidatedSources = new Set<string>();
  readonly #eligibility = new WeakMap<VueProjectSemanticIdentity, boolean>();
  readonly #executionIdentities = new WeakSet<VueProjectSemanticIdentity>();
  readonly #boundContexts = new Map<
    string,
    { record: VueContextRecord; identity: VueProjectSemanticIdentity }
  >();
  readonly #adoptionDecisions = new Map<string, CacheDecisionReference>();
  readonly #previousModuleContexts: ReadonlyMap<string, string>;
  readonly #graphFacts = new WeakMap<VueContextRecord, VueGraphFacts>();
  readonly #memo = new VueAnalysisMemo();
  readonly records: Record<string, VueContextRecord> = {};
  readonly cache: NativeAnalysisCache;
  constructor(
    cache: NativeAnalysisCache,
    previousModuleContexts?: ReadonlyMap<string, string>,
  ) {
    this.cache = cache;
    const previous = cache.previous?.vueContexts ?? {};
    this.#previousModuleContexts =
      previousModuleContexts ??
      new Map(
        analysisRecordEntries(previous).map(([id, record]) => [
          record.moduleContextId,
          id,
        ]),
      );
  }

  #qualify(identity: VueProjectSemanticIdentity): boolean {
    const isSupported = isVueAnalysisSupported(identity);
    this.#eligibility.set(identity, isSupported);
    if (!isSupported) {
      recordCacheMiss('vue-context', 'vue-unsupported-inputs', {
        file: sourceConfig(identity),
        bypassed: true,
      });
      return this.#reject('vue-unsupported-inputs');
    }
    observeVueTools(identity, new QueryTrace(this.cache.inputs));
    return true;
  }

  #reject(reason: string): false {
    this.cache.fallback(reason);
    return false;
  }

  #state(identity: VueProjectSemanticIdentity): VueRecordState {
    const id = this.#memo.contextId(identity);
    let state = this.#existingState(identity);
    if (state === undefined) {
      const restored = this.#restore(identity);
      const inputs = this.cache.inputs;
      const areConfigsCurrent = inputs.configCurrent(
        identity.configClosure.map(({ filePath }) => filePath),
      );
      const previous =
        areConfigsCurrent &&
        !this.#invalidatedSources.has(sourceConfig(identity))
          ? (this.#previous(id) ??
            this.#previousModuleRecord(vueModuleContextId(identity)))
          : undefined;
      state = new VueRecordState(identity, this.cache, restored, previous);
      this.#states.set(id, state);
    }
    return state;
  }

  #existingState(
    identity: VueProjectSemanticIdentity,
  ): VueRecordState | undefined {
    const state = this.#states.get(this.#memo.contextId(identity));
    if (state !== undefined) retainVueExecutionInputs(state.identity, identity);
    return state;
  }

  #previousModuleRecord(id: string): VueContextRecord | undefined {
    const row = this.#previousModuleContexts.get(id);
    return row === undefined
      ? undefined
      : readAnalysisRecord(this.cache.previous?.vueContexts, row);
  }

  #previous(id: string): VueContextRecord | undefined {
    const record = readAnalysisRecord(this.cache.previous?.vueContexts, id);
    return (
      this.records[id] ??
      (record === undefined ||
      this.#invalidatedSources.has(recordSourceConfig(record))
        ? undefined
        : record)
    );
  }

  #restore(
    identity: VueProjectSemanticIdentity,
    moduleOwners?: string,
  ): VueContextRecord | undefined {
    if (this.cache.inputs.toolchainChanged)
      return this.#miss('toolchain-input-changed', sourceConfig(identity));
    const id = this.#memo.contextId(identity);
    const record = this.#qualified.has(id)
      ? this.records[id]
      : this.#validate(identity, id, moduleOwners);
    this.#bindExecutionInputs(identity, record);
    return record;
  }

  #bindExecutionInputs(
    identity: VueProjectSemanticIdentity,
    record: VueContextRecord | undefined,
  ): void {
    if (record === undefined || this.#executionIdentities.has(identity)) return;
    const id = this.#memo.contextId(identity);
    const bound = this.#boundContexts.get(id);
    if (bound !== undefined && bound.record === record) {
      appendVueExecutionInputs(bound.identity, identity);
    } else {
      bindVueExecutionInputs(
        identity,
        this.cache.inputs,
        record.dependencies,
        this.cache.configReads.replay(),
      );
      this.#boundContexts.set(id, { record, identity });
    }
    this.#executionIdentities.add(identity);
  }

  #validate(
    identity: VueProjectSemanticIdentity,
    id: string,
    moduleOwners?: string,
  ): VueContextRecord | undefined {
    const record = this.#previous(id);
    if (record === undefined)
      return this.#miss('vue-context-record-absent', sourceConfig(identity));
    const observer = currentProfile();
    if (observer === undefined)
      return this.#adopt(identity, id, record, moduleOwners);
    return observeContextRestore(
      observer,
      'vue-context-restore',
      () => this.#adopt(identity, id, record, moduleOwners),
      {
        configPath: vueProfileConfigPath(identity),
        checker: 'vue-tsc',
        provider: 'vue',
        role:
          identity.outputProjection === undefined
            ? (identity.declarationLoading?.purpose ?? 'source')
            : 'output-projection',
      },
    );
  }

  #adopt(
    identity: VueProjectSemanticIdentity,
    id: string,
    record: VueContextRecord,
    moduleOwners?: string,
  ): VueContextRecord | undefined {
    const rejection = vueRecordRejection(
      this.cache,
      identity,
      record,
      moduleOwners,
    );
    if (rejection !== undefined)
      return this.#miss(rejection, sourceConfig(identity));
    this.cache.inputs.consume(record.dependencies);
    this.cache.inputs.consumeNative();
    this.cache.increment('restoredVueContexts');
    const origin =
      this.records[id] === record
        ? 'invocation-memory'
        : this.cache.previousOrigin;
    const config = sourceConfig(identity);
    const adopted = keepCacheDecision(
      recordCacheHit('vue-context', origin, config),
    );
    if (adopted !== undefined) this.#adoptionDecisions.set(config, adopted);
    this.records[id] = record;
    this.#qualified.add(id);
    if (origin === 'prior-disk') projectCacheResolved(identity.configPath, id);
    return record;
  }

  #miss(code: string, file: string): undefined {
    recordCacheMiss('vue-context', code, {
      file,
      absent: code === 'vue-context-record-absent' || undefined,
      basis: this.cache.snapshotDecision,
    });
  }

  #context(
    identity: VueProjectSemanticIdentity,
  ): VueRecordState | VueContextRecord | undefined {
    return this.#existingState(identity) ?? this.#restore(identity);
  }

  #read<K extends VueQueryKind>(
    query: VueQuery<K>,
    key: string,
    isReadonly = false,
  ): VueQueryResults[K] | undefined {
    if (this.cache.inputs.toolchainChanged) return undefined;
    const context = this.#context(query.identity);
    const record = context?.queries[key];
    const restored = isReadonly
      ? this.#memo.read(query.kind, record)
      : this.#memo.decode(query.kind, record);
    if (restored === undefined) {
      recordCacheMiss(
        'vue-query',
        record === undefined
          ? 'vue-query-record-absent'
          : 'vue-query-payload-invalid',
        {
          file: sourceConfig(query.identity),
          absent: record === undefined || undefined,
        },
      );
    } else {
      const id = this.#memo.contextId(query.identity);
      const origin =
        readAnalysisRecord(this.cache.previous?.vueContexts, id)?.queries[
          key
        ] === record
          ? this.cache.previousOrigin
          : 'invocation-memory';
      recordCacheHit('vue-query', origin, sourceConfig(query.identity));
    }
    return restored;
  }

  #collect<K extends VueQueryKind>(
    query: VueQuery<K>,
    key: string,
  ): VueQueryResults[K] | undefined {
    const state = this.#state(query.identity);
    const projected = this.cache.previous && query.fromModuleReceipt?.();
    this.cache.increment(
      projected === undefined ? 'vueQueries' : 'vueModuleBackedQueries',
    );
    const result = projected ?? query.collect();
    const parsed = parseVueQuery(query.kind, result);
    if (parsed === undefined) state.trace.complete = false;
    else state.captureQuery(key, query.kind, parsed);
    return result;
  }

  get hasPersistentContexts(): boolean {
    return this.#qualified.size > 0 || this.#states.size > 0;
  }

  supports(identity: VueProjectSemanticIdentity | undefined): boolean {
    return identity === undefined
      ? this.#reject('vue-identity-missing')
      : (this.#eligibility.get(identity) ?? this.#qualify(identity));
  }

  reject(reason: string): void {
    this.#reject(reason);
  }

  invalidateSource(configPath: string): void {
    this.#invalidatedSources.add(configPath);
    for (const [id, state] of this.#states) {
      if (sourceConfig(state.identity) !== configPath) continue;
      this.#states.delete(id);
      this.#afterCapture.delete(id);
      this.#eligibility.delete(state.identity);
      this.#executionIdentities.delete(state.identity);
    }
    for (const [id, record] of Object.entries(this.records)) {
      if (recordSourceConfig(record) !== configPath) continue;
      delete this.records[id];
      this.#afterCapture.delete(id);
      this.#qualified.delete(id);
    }
    for (const [id, bound] of this.#boundContexts) {
      if (recordSourceConfig(bound.record) !== configPath) continue;
      this.#boundContexts.delete(id);
    }
  }

  trace(identity: VueProjectSemanticIdentity): VueInputTrace | undefined {
    return this.supports(identity) ? this.#state(identity).trace : undefined;
  }

  existingTrace(
    identity: VueProjectSemanticIdentity,
  ): VueInputTrace | undefined {
    return this.supports(identity)
      ? this.#existingState(identity)?.trace
      : undefined;
  }

  expect(identity: VueProjectSemanticIdentity | undefined): boolean {
    if (!this.supports(identity)) return false;
    if (this.#restore(identity!) === undefined) this.#state(identity!);
    return true;
  }

  restoreGraphRecord(
    identity: VueProjectSemanticIdentity,
    moduleOwners?: string,
  ): VueContextRecord | undefined {
    if (!this.cache.previous || !this.supports(identity)) return undefined;
    const id = this.#memo.contextId(identity);
    return this.#states.has(id)
      ? undefined
      : this.#restore(identity, moduleOwners);
  }

  graphFacts(
    identity: VueProjectSemanticIdentity,
    isOwnerActive: () => boolean = () => true,
  ): VueGraphFactReader | undefined {
    const context = this.restoreGraphRecord(identity);
    if (context === undefined) return undefined;
    const id = this.#memo.contextId(identity);
    const facts =
      this.#graphFacts.get(context) ?? new VueGraphFacts(context, this.#memo);
    this.#graphFacts.set(context, facts);
    const observer = currentProfile();
    const scope =
      observer === undefined
        ? undefined
        : ([
            'project',
            observer.project(vueProfileConfigPath(identity)),
          ] as const);
    const isCurrent = () =>
      isOwnerActive() &&
      !this.cache.inputs.toolchainChanged &&
      this.records[id] === context &&
      !this.#states.has(id);
    return {
      occurrence: (record) => {
        const result = isCurrent() ? facts.read(record) : undefined;
        if (result !== undefined) {
          this.cache.increment('vueGraphOccurrenceProjections');
          observer?.metric(
            'graph.reference-facts.vue.occurrence-projections',
            scope!,
            'calls',
            1,
          );
        }
        return result;
      },
      runtimeOccurrence: (record) => {
        const result = isCurrent() ? facts.readRuntime(record) : undefined;
        if (result !== undefined) {
          this.cache.increment('vueGraphOccurrenceProjections');
          observer?.metric(
            'graph.reference-facts.vue.occurrence-projections',
            scope!,
            'calls',
            1,
          );
        }
        return result;
      },
      source: (file) => (isCurrent() ? facts.source(file) : undefined),
      readSource: (file) => (isCurrent() ? facts.readSource(file) : undefined),
      runtimeSource: (file) =>
        isCurrent() ? facts.runtimeSource(file) : undefined,
      support: () => (isCurrent() ? facts.support(isCurrent) : undefined),
    };
  }

  readExistingCompilerSource(
    identity: VueProjectSemanticIdentity,
    file: string,
  ): readonly ImportRecord[] | undefined {
    if (this.cache.inputs.toolchainChanged || !this.supports(identity))
      return undefined;
    const context = this.#context(identity);
    if (context === undefined) return undefined;
    const key = vueQueryKey('compiler-source', [file]);
    return this.#memo.read('compiler-source', context.queries[key]);
  }

  readExistingCompilerResolution(
    identity: VueProjectSemanticIdentity,
    record: ImportRecord,
  ): VueQueryResults['resolution'] | undefined {
    if (
      this.cache.inputs.toolchainChanged ||
      !hasVueOccurrenceResolution(record) ||
      !this.supports(identity)
    )
      return undefined;
    const context = this.#context(identity);
    if (context === undefined) return undefined;
    const sourceKey = vueQueryKey('compiler-source', [record.filePath]);
    const compilerRecords = this.#memo.read(
      'compiler-source',
      context.queries[sourceKey],
    );
    if (compilerRecords === undefined) return undefined;
    const matched = matchCompilerSourceRecord(compilerRecords, record);
    if (matched === undefined) return undefined;
    const key = vueQueryKey('resolution', vueResolutionRequest(matched));
    const entry = context.queries[key];
    const resolved = this.#memo.read('resolution', entry);
    if (resolved === undefined) return undefined;
    const id = this.#memo.contextId(identity);
    const origin =
      readAnalysisRecord(this.cache.previous?.vueContexts, id)?.queries[key] ===
      entry
        ? this.cache.previousOrigin
        : 'invocation-memory';
    recordCacheHit('vue-query', origin, sourceConfig(identity));
    this.cache.increment('vueQueryHits');
    return {
      ...clonePlainValue(resolved),
      provenance: 'direct-source',
      sourceRecord: clonePlainValue(record),
    };
  }

  query<K extends VueQueryKind>(
    query: VueQuery<K>,
  ): VueQueryResults[K] | undefined {
    if (!this.supports(query.identity)) return query.collect();
    const key = vueQueryKey(query.kind, query.request);
    const restored = this.#read(query, key);
    if (restored === undefined) return this.#collect(query, key);
    this.cache.increment('vueQueryHits');
    return restored;
  }

  readQuery<K extends VueQueryKind>(
    query: VueQuery<K>,
  ): VueQueryResults[K] | undefined {
    if (!this.supports(query.identity)) return query.collect();
    const key = vueQueryKey(query.kind, query.request);
    const restored = this.#read(query, key, true);
    if (restored === undefined) return this.#collect(query, key);
    this.cache.increment('vueQueryHits');
    return restored;
  }

  adoptionDecision(configPath: string): CacheDecisionReference | undefined {
    return this.#adoptionDecisions.get(configPath);
  }

  boundGraphRecord(
    identity: VueProjectSemanticIdentity,
  ): VueContextRecord | undefined {
    if (
      this.cache.inputs.toolchainChanged ||
      !this.#executionIdentities.has(identity)
    )
      return undefined;
    const id = this.#memo.contextId(identity);
    return this.#qualified.has(id) && !this.#states.has(id)
      ? this.records[id]
      : undefined;
  }

  // Only bind a fresh collection after the complete compiler trace exists.
  afterCapture(
    identity: VueProjectSemanticIdentity,
    publish: (record: VueContextRecord) => void,
  ): void {
    const id = this.#memo.contextId(identity);
    if (this.#states.has(id)) {
      const subscribers = this.#afterCapture.get(id) ?? [];
      subscribers.push(publish);
      this.#afterCapture.set(id, subscribers);
    } else if (this.#qualified.has(id) && this.records[id] !== undefined)
      publish(this.records[id]);
  }

  capture(): void {
    this.#memo.assertStable();
    for (const [id, state] of this.#states) {
      this.records[id] = state.capture(
        readAnalysisRecord(this.cache.previous?.vueContexts, id),
      );
      this.cache.inputs.consume(this.records[id].dependencies);
      const subscribers = this.#afterCapture.get(id) ?? [];
      for (const publish of subscribers) publish(this.records[id]);
      this.#afterCapture.delete(id);
    }
  }
}

function sourceConfig(identity: VueProjectSemanticIdentity): string {
  return identity.outputProjection?.sourceConfigPath ?? identity.configPath;
}

function recordSourceConfig(record: VueContextRecord): string {
  return record.project.sourceConfigPath ?? record.project.configPath;
}
