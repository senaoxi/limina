import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAnalysisRecord } from './analysis-record-origin';
import type {
  AnalysisSnapshot,
  CaptureStoredStartup,
  ConfigModuleSnapshot,
  SourceConfigHistory,
  StoredSnapshotStartup,
} from './contracts';
import { ANALYSIS_ADAPTER, ANALYSIS_SCHEMA } from './contracts';
import { currentEvidenceSpool } from './evidence-scope';
import type { NativeAnalysisCache } from './native-cache';
import { PagedAnalysisRecords } from './paged-analysis-records';
import type { CacheOrigin } from './profile-decisions';
import { type InvocationAnchors, InvocationPage } from './project-row-page';
import { currentSnapshotScopes } from './snapshot-reachability';
import {
  cloneAnalysisRecords,
  cloneAnalysisSnapshot,
} from './snapshot-receipts';
import {
  emptyRecords,
  snapshotGroups,
  type SnapshotScopes,
} from './snapshot-shards';
import { SnapshotStartupRecords } from './snapshot-startup';
import type { SourceQueryHistory } from './source-query-history';

export function currentSnapshotRecords(
  cache: NativeAnalysisCache,
): Omit<AnalysisSnapshot, 'header'> {
  const source = currentSnapshotScopes(cache);
  const result = emptyRecords();
  for (const scope of [...source.projectScopes, null]) {
    const records = source.readScope(scope);
    for (const group of snapshotGroups) {
      const entries = Object.entries(records[group]);
      for (const [id, value] of entries)
        Object.defineProperty(result[group], id, {
          enumerable: true,
          writable: true,
          configurable: true,
          value,
        });
    }
  }
  return { ...result, configModules: cache.configModules };
}
export function emptySnapshot(
  identity: string,
  configVersion?: string,
): AnalysisSnapshot {
  return {
    header: {
      schema: ANALYSIS_SCHEMA,
      implementation: ANALYSIS_ADAPTER,
      identity,
      configVersion: configVersion ?? null,
      revision: randomUUID(),
      packageScopes: { manifests: {}, configs: {} },
    },
    configModules: emptyConfigModules(),
    inputs: {},
    projects: {},
    queries: {},
    runtimeQueries: {},
    importers: {},
    files: {},
    contexts: {},
    vueContexts: {},
    astroContexts: {},
    sourceConfigs: {},
    moduleProjections: {},
    declarationCandidates: {},
  };
}

export function matchingConfigSnapshot(
  previous: AnalysisSnapshot | undefined,
  identity: string,
  configVersion: string | undefined,
): AnalysisSnapshot | undefined {
  if (previous === undefined) return undefined;
  const matches = [
    configVersion !== undefined,
    previous.header.configVersion === configVersion,
    previous.header.identity === identity,
    previous.header.schema === ANALYSIS_SCHEMA,
    hasCompleteConfigModules(previous),
    previous.header.implementation === ANALYSIS_ADAPTER,
  ];
  return matches.every(Boolean) ? previous : undefined;
}

function snapshotHeader(
  cache: NativeAnalysisCache,
): AnalysisSnapshot['header'] {
  return {
    schema: ANALYSIS_SCHEMA,
    implementation: ANALYSIS_ADAPTER,
    identity: cache.identity,
    packageScopes: cache.packageScopes,
    configVersion: cache.configVersion ?? null,
    revision: randomUUID(),
  };
}

export type SnapshotPublication = Pick<
  AnalysisSnapshot,
  'header' | 'configModules'
> &
  SnapshotScopes;

export function snapshotPublication(
  cache: NativeAnalysisCache,
  borrowed?: InvocationAnchors,
): SnapshotPublication {
  return {
    header: snapshotHeader(cache),
    configModules: cache.configModules,
    ...currentSnapshotScopes(cache, borrowed),
  };
}

// The consumer epoch owns a detached candidate even before a durable publish.
export function invocationSnapshot(
  cache: NativeAnalysisCache,
  captureStartup?: CaptureStoredStartup,
): AnalysisSnapshot {
  const borrowed: InvocationAnchors | undefined =
    currentEvidenceSpool() && new Map();
  const source = snapshotPublication(cache, borrowed);
  const startup = captureStartup && new SnapshotStartupRecords();
  const pages = new Map<string | null, InvocationPage>();
  const records = new PagedAnalysisRecords(
    (scope) => pages.get(scope)!.read(),
    (scope, rows) => pages.get(scope)!.publish(rows),
  );
  for (const scope of [...source.projectScopes, null]) {
    const rows = cloneAnalysisRecords(source.readScope(scope), true);
    startup?.collect(rows);
    pages.set(scope, new InvocationPage(rows, borrowed));
    borrowed?.clear();
    records.register(
      scope,
      Object.fromEntries(
        snapshotGroups.map((group) => [group, Object.keys(rows[group])]),
      ),
    );
  }
  const snapshot = records.snapshot(
    structuredClone({
      header: source.header,
      configModules: source.configModules,
    }),
  );
  if (startup !== undefined) captureStartup?.({ snapshot, ...startup });
  return snapshot;
}

export function snapshotModel(cache: NativeAnalysisCache): AnalysisSnapshot {
  return { header: snapshotHeader(cache), ...cache.snapshotRecords() };
}
export function newSnapshot(cache: NativeAnalysisCache): AnalysisSnapshot {
  return cloneAnalysisSnapshot(snapshotModel(cache));
}
export function isSameData(previous: unknown, current: unknown): boolean {
  return previous !== undefined && isDeepStrictEqual(previous, current);
}
export function retainData<T>(previous: T | undefined, current: T): T {
  return isSameData(previous, current) ? previous! : current;
}

// Core-only in-memory caches own no configuration loader. Production preflight
// always supplies the invocation's evidence before the store can restore data.
export function emptyConfigModules(): ConfigModuleSnapshot {
  return {
    loader: 'in-memory',
    files: [],
    resolutions: [],
    complete: true,
    dependencies: [],
    otherUnknownReasons: [],
  };
}

export function areSameConfigModuleRecords(
  previous: ConfigModuleSnapshot,
  current: ConfigModuleSnapshot,
): boolean {
  const records = (snapshot: ConfigModuleSnapshot): unknown => ({
    ...snapshot,
    files: snapshot.files.map(({ metadata, ...file }) => ({
      ...file,
      kind: metadata.kind,
    })),
  });
  return isDeepStrictEqual(records(previous), records(current));
}
function hasCompleteConfigModules(snapshot: AnalysisSnapshot): boolean {
  return snapshot.configModules?.complete ?? false;
}
export interface ConfigCacheOptions {
  discoveryHistory?: SourceConfigHistory;
  sourceQueries?: SourceQueryHistory;
  allowResidentReuse?: boolean;
  startup?: StoredSnapshotStartup;
  previousOrigin?: CacheOrigin;
  liveConfigTimes?: ReadonlyMap<string, number>;
  configVersion?: string;
  configModules?: ConfigModuleSnapshot;
}
function configOptions(
  options: string | ConfigCacheOptions | undefined,
): ConfigCacheOptions {
  return typeof options === 'string'
    ? { configVersion: options }
    : (options ?? {});
}
function cacheConfigModules(
  previous: AnalysisSnapshot | undefined,
  options: ConfigCacheOptions,
): ConfigModuleSnapshot {
  return options.configModules ?? previousConfigModules(previous);
}
export function configCacheState(
  identity: string,
  previous: AnalysisSnapshot | undefined,
  options: string | ConfigCacheOptions | undefined,
): ConfigCacheOptions & {
  configModules: ConfigModuleSnapshot;
  previous?: AnalysisSnapshot;
} {
  const config = configOptions(options);
  const configModules = cacheConfigModules(previous, config);
  const candidate = matchingConfigSnapshot(
    previous,
    identity,
    config.configVersion,
  );
  return {
    ...config,
    configModules,
    previous: matchingModuleRecords(candidate, configModules),
  };
}
function matchingModuleRecords(
  candidate: AnalysisSnapshot | undefined,
  configModules: ConfigModuleSnapshot,
): AnalysisSnapshot | undefined {
  if (candidate === undefined) return undefined;
  return areSameConfigModuleRecords(candidate.configModules, configModules)
    ? candidate
    : undefined;
}
export function isUnchangedCache(cache: NativeAnalysisCache): boolean {
  if (
    cache.previous === undefined ||
    !isDeepStrictEqual(cache.previous.header.packageScopes, cache.packageScopes)
  )
    return false;
  const previous = cache.previous;
  if (!areSameConfigModuleRecords(previous.configModules, cache.configModules))
    return false;
  const source = currentSnapshotScopes(cache);
  const counts = new Map<keyof ReturnType<typeof emptyRecords>, number>();
  for (const scope of [...source.projectScopes, null]) {
    if (scope !== null && source.checkUnchangedScope !== undefined) {
      const fastCounts = source.checkUnchangedScope(scope, previous);
      if (fastCounts === null) return false;
      if (fastCounts !== undefined) {
        for (const group of snapshotGroups)
          counts.set(group, (counts.get(group) ?? 0) + fastCounts[group]);
        continue;
      }
    }
    const records = source.readScope(scope);
    for (const group of snapshotGroups) {
      const ids = Object.keys(records[group]);
      if (
        ids.some(
          (id) =>
            !isAnalysisRecord<unknown>(previous[group], id, records[group][id]),
        )
      )
        return false;
      counts.set(group, (counts.get(group) ?? 0) + ids.length);
    }
  }
  return snapshotGroups.every(
    (group) => counts.get(group) === Object.keys(previous[group]).length,
  );
}

function previousConfigModules(
  previous: AnalysisSnapshot | undefined,
): ConfigModuleSnapshot {
  return previous?.configModules ?? emptyConfigModules();
}
