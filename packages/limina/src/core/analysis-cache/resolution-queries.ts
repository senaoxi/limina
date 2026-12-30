import { withoutAnalysisReads } from '#utils/analysis-input';
import { isPlainRecord } from '#utils/values';
import type ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { readAnalysisRecord } from './analysis-record-origin';
import type {
  AnalysisCacheMetrics,
  InputDependency,
  ResolutionRecord,
} from './contracts';
import { hasDeclarationReceipt } from './declaration-schema';
import { analysisHash } from './identity';
import type { AnalysisInputs } from './inputs';
import {
  type CacheOrigin,
  recordCacheHit,
  recordCacheMiss,
} from './profile-decisions';
import { QueryTrace } from './query-trace';
import type { replaySourceQueries } from './source-query-history';
import { type StoredHashIndex, storedHashIndex } from './stored-key-index';

export interface ResolutionQueryBinding<T> {
  configPaths?: readonly string[];
  formatManifests?: readonly string[];
  host: ts.ModuleResolutionHost;
  resolve(host: ts.ModuleResolutionHost): T;
}

export interface TracedSiblingResolution {
  readonly complete: boolean;
  readonly dependencies: readonly InputDependency[];
  readonly plain: unknown;
}

export type ResolutionQuery<T> = {
  contextId: string;
  file: string;
  identity: unknown;
  retain?: boolean;
  receipts?: Set<string>;
  owners?(target: string): string[] | undefined;
  configPaths?: readonly string[];
  runtimeSource?: string;
  siblingReuse?: {
    readonly cache: Map<string, TracedSiblingResolution>;
    readonly key: string;
  };
} & (ResolutionQueryBinding<T> | { prepare(): ResolutionQueryBinding<T> });
interface QueryOptions {
  records?: Record<string, ResolutionRecord>;
  replayModule?: ReturnType<typeof replaySourceQueries>;
  write?(id: string, value: ResolutionRecord, isBorrowed?: true): void;
  inputs: AnalysisInputs;
  previous: Record<string, ResolutionRecord>;
  metrics: AnalysisCacheMetrics;
  dirty: ReadonlySet<string>;
  origin?: CacheOrigin;
  previousReceipt?(contextId: string, id: string): string | undefined;
}

type ResolutionRejection = string | { dependency: InputDependency };
type FileQueries = Map<string, Set<string>>;
interface StoredFileQueries {
  keys: (string | number)[];
  ends: number[];
}

function internString(value: string, paths: Map<string, string>): string {
  const known = paths.get(value);
  if (known !== undefined) return known;
  paths.set(value, value);
  return value;
}

function clonePlainJsonValue(
  value: unknown,
  state: { isComplete: boolean; shouldFallback: boolean },
  paths: Map<string, string>,
  isTopLevel: boolean,
  shouldInternStrings: boolean,
): unknown {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string') {
    return shouldInternStrings ? internString(value as string, paths) : value;
  }
  if (kind === 'boolean') return value;
  if (kind === 'number') return Number.isFinite(value) ? value : null;
  if (kind === 'bigint') {
    state.shouldFallback = true;
    return null;
  }
  if (kind !== 'object') return undefined;
  const object = value as Record<string, unknown>;
  if (typeof object.toJSON === 'function') {
    state.shouldFallback = true;
    return null;
  }
  if (Array.isArray(object)) {
    const length = object.length;
    const copy = Array.from<unknown>({ length });
    for (let index = 0; index < length; index += 1) {
      const element = object[index];
      if (typeof element === 'string') {
        copy[index] = shouldInternStrings
          ? internString(element, paths)
          : element;
        continue;
      }
      if (element === null || typeof element === 'boolean') {
        copy[index] = element;
        continue;
      }
      if (typeof element === 'number') {
        copy[index] = Number.isFinite(element) ? element : null;
        continue;
      }
      const cloned = clonePlainJsonValue(
        element,
        state,
        paths,
        false,
        shouldInternStrings,
      );
      if (state.shouldFallback) return null;
      copy[index] = cloned === undefined ? null : cloned;
    }
    return copy;
  }
  if (!isPlainRecord(object)) {
    state.shouldFallback = true;
    return null;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(object)) {
    if (key === 'file') {
      state.isComplete = false;
      continue;
    }
    if (
      child === undefined ||
      typeof child === 'function' ||
      typeof child === 'symbol'
    )
      continue;
    if (child === null || typeof child === 'boolean') {
      copy[key] = child;
      continue;
    }
    if (typeof child === 'string') {
      copy[key] = child;
      continue;
    }
    if (typeof child === 'number') {
      copy[key] = Number.isFinite(child) ? child : null;
      continue;
    }
    const shouldIntern =
      isTopLevel &&
      (key === 'failedLookupLocations' || key === 'affectingLocations');
    const cloned = clonePlainJsonValue(
      child,
      state,
      paths,
      false,
      shouldIntern,
    );
    if (state.shouldFallback) return null;
    if (cloned !== undefined) copy[key] = cloned;
  }
  return copy;
}

function plainResolution(
  raw: unknown,
  paths: Map<string, string>,
): { value: unknown; complete: boolean } {
  const state = { isComplete: true, shouldFallback: false };
  const fast = clonePlainJsonValue(raw, state, paths, true, false);
  if (!state.shouldFallback) {
    return { value: fast, complete: state.isComplete };
  }
  let isComplete = true;
  const encoded = JSON.stringify(raw, (key, value) => {
    if (key === 'file') isComplete = false;
    return key === 'file' ? undefined : value;
  });
  const value: unknown = JSON.parse(encoded);
  if (isPlainRecord(value)) {
    shareLookupPaths(value.failedLookupLocations, paths);
    shareLookupPaths(value.affectingLocations, paths);
  }
  return { value, complete: isComplete };
}

function cloneResolutionValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const length = value.length;
    const copy = Array.from<unknown>({ length });
    for (let index = 0; index < length; index += 1) {
      const item = value[index];
      copy[index] =
        item === null || typeof item !== 'object'
          ? item
          : cloneResolutionValue(item);
    }
    return copy as T;
  }
  if (!isPlainRecord(value)) return structuredClone(value);
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    copy[key] =
      item === null || typeof item !== 'object'
        ? item
        : cloneResolutionValue(item);
  }
  return copy as T;
}

// Each query owns its result and its ordered lookup lists. The path text in
// those lists can repeat thousands of times across independent resolutions.
function shareLookupPaths(
  locations: unknown,
  paths: Map<string, string>,
): void {
  if (!Array.isArray(locations)) return;
  for (const [index, path] of locations.entries()) {
    if (typeof path !== 'string') continue;
    const known = paths.get(path);
    if (known === undefined) paths.set(path, path);
    else locations[index] = known;
  }
}

function resolutionOwners(
  raw: unknown,
  owners: NonNullable<ResolutionQuery<unknown>['owners']>,
): string[] | undefined {
  const result = raw as {
    resolvedModule?: { resolvedFileName: string };
    resolvedTypeReferenceDirective?: { resolvedFileName: string };
  };
  const target = result.resolvedModule ?? result.resolvedTypeReferenceDirective;
  return target?.resolvedFileName ? owners(target.resolvedFileName) : [];
}

export class ResolutionQueries {
  readonly #options: QueryOptions;
  readonly #index?: StoredHashIndex;
  readonly #lookupPaths = new Map<string, string>();
  readonly #byContext = new Map<string, FileQueries | StoredFileQueries>();
  readonly #exposed = new WeakSet<FileQueries>();
  readonly records: Record<string, ResolutionRecord>;
  readonly retained: Set<string> = new Set<string>();
  constructor(options: QueryOptions) {
    this.#options = options;
    this.#index = storedHashIndex(options.previous);
    this.records = options.records ?? {};
  }

  #files(contextId: string): FileQueries | undefined {
    const stored = this.#byContext.get(contextId);
    if (stored === undefined || stored instanceof Map) return stored;
    const files: FileQueries = new Map();
    const key = (id: number | string): string =>
      typeof id === 'string' ? id : this.#index!.key(id);
    let start = 0;
    for (const end of stored.ends) {
      files.set(
        key(stored.keys[start]!),
        new Set(stored.keys.slice(start + 1, end).map(key)),
      );
      start = end;
    }
    this.#byContext.set(contextId, files);
    return files;
  }

  #subscribe(contextId: string, file: string, id: string): void {
    const files = this.#files(contextId) ?? new Map<string, Set<string>>();
    const queries = files.get(file) ?? new Set<string>();
    queries.add(id);
    files.set(file, queries);
    this.#byContext.set(contextId, files);
  }

  #rejection<T>(
    record: ResolutionRecord,
    query: ResolutionQuery<T>,
  ): ResolutionRejection | undefined {
    if (record.coverage !== 'complete') return 'resolution-coverage-unknown';
    if (query.owners !== undefined) {
      const current = resolutionOwners(record.result, query.owners);
      if (
        !current ||
        JSON.stringify(current) !== JSON.stringify(record.targetOwners)
      )
        return 'resolution-target-ownership-changed';
    }
    const hasReceipt = hasResolutionReceipt(record);
    const dependency = record.dependencies.find(
      (input) => !this.#options.inputs.valid(input),
    );
    return hasReceipt
      ? dependency === undefined
        ? undefined
        : { dependency }
      : 'resolution-receipt-missing';
  }

  #restore<T>(id: string, record: ResolutionRecord): T {
    this.restore(id, record);
    return cloneResolutionValue(record.result) as T;
  }

  #resolve<T>(query: ResolutionQuery<T>, id: string): T {
    const baseDependencies = new Map<string, InputDependency>();
    const addBase = (
      path: string,
      kind: Parameters<AnalysisInputs['observe']>[1],
    ) => {
      const dependency = this.#options.inputs.observe(path, kind);
      baseDependencies.set(dependency.inputId, dependency);
    };
    const binding = 'prepare' in query ? query.prepare() : query;
    const configPaths = new Set([
      ...(query.configPaths ?? []),
      ...(binding.configPaths ?? []),
    ]);
    for (const path of configPaths) addBase(path, 'config-mtime');
    const formatManifests = binding.formatManifests ?? [];
    for (const path of formatManifests) addBase(path, 'manifest');
    if (query.runtimeSource !== undefined) {
      addBase(query.file, 'content');
      addBase(query.file, 'binding');
    }
    this.#options.metrics.resolverCalls += 1;
    const sibling = query.siblingReuse;
    const siblingHit = sibling?.cache.get(sibling.key);
    if (siblingHit !== undefined) {
      const observer = currentProfile();
      if (observer !== undefined) {
        observer.metric(
          'cache.native-resolution.resolve',
          observer.currentScope,
          'calls',
          1,
        );
      }
      for (const dependency of siblingHit.dependencies) {
        baseDependencies.set(dependency.inputId, dependency);
      }
      const storedValue = cloneResolutionValue(siblingHit.plain);
      const targetOwners =
        query.owners && resolutionOwners(storedValue, query.owners);
      const record: ResolutionRecord = {
        contextId: query.contextId,
        file: query.file,
        request: query.identity,
        result: storedValue,
        ...(query.owners && { targetOwners: targetOwners ?? null }),
        dependencies: baseDependencies.values().toArray(),
        coverage: siblingHit.complete ? 'complete' : 'unknown',
      };
      if (this.#options.write) this.#options.write(id, record);
      else this.records[id] = record;
      this.#options.inputs.consume(record.dependencies);
      return cloneResolutionValue(siblingHit.plain) as T;
    }
    const trace = new QueryTrace(this.#options.inputs);
    const resolve = () => {
      const host = trace.host(binding.host);
      const observer = currentProfile();
      if (observer === undefined) return binding.resolve(host);
      const scope = observer.currentScope;
      observer.metric('cache.native-resolution.resolve', scope, 'calls', 1);
      return observer.sumElapsed(
        'cache.native-resolution.resolve-elapsed-sum',
        scope,
        () => binding.resolve(host),
      );
    };
    const raw =
      query.receipts === undefined ? resolve() : withoutAnalysisReads(resolve);
    trace.raw(raw);
    const plain = plainResolution(raw, this.#lookupPaths);
    const isComplete = trace.complete && plain.complete;
    if (sibling !== undefined && isComplete) {
      sibling.cache.set(sibling.key, {
        complete: true,
        dependencies: trace.dependencies.values().toArray(),
        plain: plain.value,
      });
    }
    for (const [dependencyId, dependency] of trace.dependencies) {
      baseDependencies.set(dependencyId, dependency);
    }
    const targetOwners = query.owners && resolutionOwners(raw, query.owners);
    const record: ResolutionRecord = {
      contextId: query.contextId,
      file: query.file,
      request: query.identity,
      result: plain.value,
      ...(query.owners && { targetOwners: targetOwners ?? null }),
      dependencies: baseDependencies.values().toArray(),
      coverage: isComplete ? 'complete' : 'unknown',
    };
    if (this.#options.write) this.#options.write(id, record);
    else this.records[id] = record;
    this.#options.inputs.consume(record.dependencies);
    return raw;
  }

  #priorRejection<T>(
    old: ResolutionRecord,
    query: ResolutionQuery<T>,
    id: string,
  ): ResolutionRejection | undefined {
    const rejection = this.#rejection(old, query);
    if (rejection !== undefined) return rejection;
    return query.receipts &&
      this.#options.previousReceipt?.(query.contextId, id) !==
        nativeFingerprint(old)
      ? 'resolution-context-receipt-mismatch'
      : undefined;
  }

  #previous<T>(query: ResolutionQuery<T>, id: string): T {
    const old = readAnalysisRecord(this.#options.previous, id);
    if (this.#options.dirty.has(id) || this.#options.inputs.toolchainChanged) {
      recordCacheMiss(
        'native-resolution',
        this.#options.dirty.has(id)
          ? 'resolution-invalidated'
          : 'toolchain-input-changed',
        { file: query.file, bypassed: old === undefined || undefined },
      );
      return this.#resolve(query, id);
    }
    if (old === undefined) {
      const module = query.receipts
        ? this.#options.replayModule?.(id)
        : query.runtimeSource !== undefined && query.configPaths
          ? this.#options.replayModule?.(id, {
              source: query.runtimeSource,
              configs: query.configPaths,
            })
          : undefined;
      if (module && this.#rejection(module, query) === undefined) {
        this.#options.metrics.queryHits += 1;
        recordCacheHit(
          'native-resolution',
          this.#options.origin ?? 'unknown',
          query.file,
        );
        return this.#restore<T>(id, module);
      }
      this.#recordRejected(query.file, 'resolution-record-absent');
      return this.#resolve(query, id);
    }
    const observer = currentProfile();
    let rejection: ResolutionRejection | undefined;
    if (observer === undefined) {
      rejection = this.#priorRejection(old, query, id);
    } else {
      const scope = observer.currentScope;
      observer.metric(
        'cache.native-resolution.prior-admission.calls',
        scope,
        'calls',
        1,
      );
      rejection = observer.sumElapsed(
        'cache.native-resolution.prior-admission.elapsed-sum',
        scope,
        () => this.#priorRejection(old, query, id),
      );
    }
    if (rejection !== undefined) {
      this.#recordRejected(query.file, rejection);
      return this.#resolve(query, id);
    }
    this.#options.metrics.queryHits += 1;
    recordCacheHit(
      'native-resolution',
      this.#options.origin ?? 'unknown',
      query.file,
    );
    return this.#restore<T>(id, old);
  }

  #recordRejected(file: string, rejection: ResolutionRejection): void {
    if (typeof rejection === 'string') {
      recordCacheMiss('native-resolution', rejection, {
        file,
        absent: rejection === 'resolution-record-absent' || undefined,
      });
      return;
    }
    const { inputId } = rejection.dependency;
    const inputs = this.#options.inputs;
    const input = inputs.records[inputId] ?? inputs.previous[inputId];
    recordCacheMiss('native-resolution', 'resolution-input-stale', {
      file,
      input:
        input === undefined
          ? undefined
          : { kind: input.kind, file: input.path },
    });
  }

  complete(contextIds: readonly string[]): void {
    this.#lookupPaths.clear();
    for (const contextId of contextIds) {
      const files = this.#byContext.get(contextId);
      if (!(files instanceof Map) || this.#exposed.has(files)) continue;
      const keys: (string | number)[] = [];
      const ends: number[] = [];
      for (const [file, ids] of files) {
        keys.push(file);
        for (const id of ids) keys.push(this.#index?.position(id) ?? id);
        ends.push(keys.length);
      }
      this.#byContext.set(contextId, { keys, ends });
    }
  }

  evict(id: string): void {
    const record = this.records[id];
    if (record !== undefined)
      this.#files(record.contextId)?.get(record.file)?.delete(id);
    delete this.records[id];
    this.retained.delete(id);
  }

  byFile(contextId: string): Map<string, Set<string>> {
    const files = this.#files(contextId);
    if (files === undefined) return new Map();
    this.#exposed.add(files);
    return files;
  }

  restore(id: string, record: ResolutionRecord): void {
    this.#subscribe(record.contextId, record.file, id);
    this.#options.inputs.consume(record.dependencies);
    if (this.#options.write) this.#options.write(id, record, true);
    else this.records[id] = record;
  }

  query<T>(query: ResolutionQuery<T>): T {
    const id = analysisHash([query.contextId, query.file, query.identity]);
    query.receipts?.add(id);
    if (query.retain) this.retained.add(id);
    this.#subscribe(query.contextId, query.file, id);
    const current = this.records[id];
    if (
      current !== undefined &&
      this.#rejection(current, query) === undefined
    ) {
      recordCacheHit('native-resolution', 'invocation-memory', query.file);
      return this.#restore<T>(id, current);
    }
    return this.#previous(query, id);
  }
}

export function hasResolutionReceipt(record: ResolutionRecord): boolean {
  const request = record.request;
  return (
    !Array.isArray(request) ||
    request[0] === 'library' ||
    hasResultReceipt(record.result)
  );
}
function hasResultReceipt(raw: unknown): boolean {
  const result = raw as {
    resolvedModule?: { resolvedFileName: string };
    resolvedTypeReferenceDirective?: { resolvedFileName: string };
  };
  const target = result.resolvedModule ?? result.resolvedTypeReferenceDirective;
  return target === undefined || hasDeclarationReceipt(target);
}
