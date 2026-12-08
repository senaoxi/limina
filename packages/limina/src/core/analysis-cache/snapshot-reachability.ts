import { compareCodeUnits } from '#utils/collections';
import type { InputDependency } from './contracts';
import { analysisHash } from './identity';
import {
  moduleProjectionScope,
  readModuleProjection,
} from './module-projection-records';
import type { NativeAnalysisCache } from './native-cache';
import type { InvocationAnchors } from './project-row-page';
import { analysisRecordEntries } from './record-iteration';
import {
  emptyRecords,
  snapshotGroups,
  type SnapshotLedgerExclude,
  type SnapshotRecordGroups,
  type SnapshotScopes,
} from './snapshot-shards';

type Scope = string | null;
type Group = keyof SnapshotRecordGroups;
type Keys = Partial<Record<Group, string[]>>;

function addInputs(
  referenced: Set<string>,
  inputs: readonly InputDependency[],
): void {
  for (const input of inputs) referenced.add(input.inputId);
}

function addIds(target: Set<string>, ids: readonly string[]): void {
  for (const id of ids) target.add(id);
}

function select<T>(
  rows: Record<string, T>,
  ids: readonly string[] = [],
): Record<string, T> {
  return Object.fromEntries(ids.values().map((id) => [id, rows[id]!]));
}

function scopeKeys(scopes: Map<Scope, Keys>, scope: Scope): Keys {
  let keys = scopes.get(scope);
  if (keys === undefined) {
    keys = {};
    scopes.set(scope, keys);
  }
  return keys;
}

/** Match the insertion order of v5 partitioning: first group and first ordered
 * surviving ID. Only row keys, membership and receipt IDs span scopes. */
function orderedProjects(scopes: Map<Scope, Keys>): string[] {
  const projects = new Set<string>();
  for (const group of snapshotGroups) {
    const byFirstKey: [string, string][] = [];
    for (const [scope, keys] of scopes) {
      const first = keys[group]?.sort(compareCodeUnits)[0];
      if (scope !== null && first !== undefined)
        byFirstKey.push([scope, first]);
    }
    byFirstKey.sort((a, b) => compareCodeUnits(a[1], b[1]));
    for (const [scope] of byFirstKey) projects.add(scope);
  }
  return [...projects];
}

export function currentSnapshotScopes(
  cache: NativeAnalysisCache,
  borrowed?: InvocationAnchors,
): SnapshotScopes {
  cache.vue.capture();
  const scopes = new Map<Scope, Keys>();
  const members = new Set<string>();
  const referenced = new Set(cache.inputs.configInputs);
  const used = new Set(cache.retainedQueryIds);
  for (const { path, version } of cache.epoch.governedSourceInputs()) {
    const id = JSON.stringify(['physical', 'content', path]);
    const source = cache.inputs.records[id];
    if (source !== undefined && analysisHash(source.version) === version)
      referenced.add(id);
  }

  for (const scope of cache.currentRecordScopes()) {
    const current = cache.currentScopeRecords(scope);
    const keys = scopeKeys(scopes, scope);
    const contexts = current.contexts;
    keys.contexts = Object.keys(contexts);
    const sources = new Map<string, Set<string | null>>();
    for (const id of keys.contexts) {
      const context = contexts[id]!;
      sources.set(id, new Set(Object.values(context.sources)));
      addIds(used, context.queryIds);
      addIds(used, context.sharedEnvironment.queryIds);
      addIds(members, context.native?.inventory.members ?? []);
      addInputs(referenced, context.dependencies);
      addInputs(referenced, context.environment.dependencies);
      addInputs(referenced, context.sharedEnvironment.dependencies);
    }
    const importers = current.importers;
    keys.importers = [];
    for (const id in importers) {
      if (!Object.hasOwn(importers, id)) continue;
      const row = importers[id]!;
      if (!sources.get(row.contextId)?.has(id)) continue;
      keys.importers.push(id);
      addIds(used, row.queryIds);
      addInputs(referenced, row.dependencies);
    }
    const projects = current.projects;
    keys.projects = Object.keys(projects);
    for (const id of keys.projects) addIds(members, projects[id]!.members);
    keys.queries = Object.keys(current.queries);
  }
  for (const keys of scopes.values())
    keys.queries = keys.queries?.filter((id) => used.has(id));
  // The readScope closure can keep the filter's lexical environment alive.
  // Surviving IDs are now owned by the ordered scope keys.
  used.clear();
  const sourceConfigs = cache.sourceConfigProjections.snapshotRecords();
  for (const id of Object.keys(sourceConfigs))
    scopeKeys(scopes, id).sourceConfigs = [id];
  for (const id of Object.keys(cache.moduleProjections)) {
    const scope = moduleProjectionScope(cache.moduleProjections, id);
    (scopeKeys(scopes, scope).moduleProjections ??= []).push(id);
  }
  for (const [id, row] of analysisRecordEntries(cache.runtimeQueries)) {
    (scopeKeys(scopes, row.contextId).runtimeQueries ??= []).push(id);
    addInputs(referenced, row.dependencies);
  }
  for (const [id, row] of analysisRecordEntries(cache.vue.records)) {
    (scopeKeys(scopes, row.project.configPath).vueContexts ??= []).push(id);
    addInputs(referenced, row.dependencies);
    addInputs(referenced, row.environment.dependencies);
  }
  return {
    projectScopes: orderedProjects(scopes),
    resolveInput(id) {
      return cache.inputs.records[id];
    },
    resolveFile(file) {
      return cache.files[file];
    },
    readScope(scope, exclude?: SnapshotLedgerExclude) {
      const keys = scopes.get(scope) ?? {};
      const native = cache.currentScopeRecords(scope, borrowed);
      const records = emptyRecords();
      records.queries = select(native.queries, keys.queries);
      for (const query of Object.values(records.queries))
        addInputs(referenced, query.dependencies);
      records.importers = select(native.importers, keys.importers);
      records.projects = select(native.projects, keys.projects);
      records.contexts = select(native.contexts, keys.contexts);
      records.runtimeQueries = select(
        cache.runtimeQueries,
        keys.runtimeQueries,
      );
      records.vueContexts = select(cache.vue.records, keys.vueContexts);
      records.sourceConfigs = select(sourceConfigs, keys.sourceConfigs);
      records.moduleProjections = Object.fromEntries(
        (keys.moduleProjections ?? []).map((id) => [
          id,
          readModuleProjection(cache.moduleProjections, id)!,
        ]),
      );
      if (scope === null) {
        // The ledger follows the project reads, which contributed query receipts.
        const ledgerNeededInputs = new Set<string>();
        const ledgerNeededFiles = new Set<string>();
        if (exclude !== undefined) {
          for (const query of Object.values(records.queries))
            addInputs(ledgerNeededInputs, query.dependencies);
          for (const runtimeQuery of Object.values(records.runtimeQueries))
            addInputs(ledgerNeededInputs, runtimeQuery.dependencies);
          for (const importer of Object.values(records.importers))
            addInputs(ledgerNeededInputs, importer.dependencies);
          for (const context of Object.values(records.contexts)) {
            addInputs(ledgerNeededInputs, context.dependencies);
            addInputs(ledgerNeededInputs, context.environment.dependencies);
            addInputs(
              ledgerNeededInputs,
              context.sharedEnvironment.dependencies,
            );
            addIds(ledgerNeededFiles, context.native?.inventory.members ?? []);
          }
          for (const vue of Object.values(records.vueContexts)) {
            addInputs(ledgerNeededInputs, vue.dependencies);
            addInputs(ledgerNeededInputs, vue.environment.dependencies);
          }
        }
        const paths = new Set<string>();
        for (const id of referenced) paths.add(cache.inputs.records[id]!.path);
        const inputIds: string[] = [];
        for (const id in cache.inputs.records) {
          if (!Object.hasOwn(cache.inputs.records, id)) continue;
          if (
            exclude !== undefined &&
            exclude.inputs.has(id) &&
            !ledgerNeededInputs.has(id)
          )
            continue;
          const input = cache.inputs.records[id]!;
          if (
            referenced.has(id) ||
            members.has(input.path) ||
            (input.kind === 'binding' && paths.has(input.path))
          )
            inputIds.push(id);
        }
        inputIds.sort(compareCodeUnits);
        records.inputs = select(cache.inputs.records, inputIds);
        const fileNames: string[] = [];
        for (const file of Object.keys(cache.files)) {
          if (
            exclude !== undefined &&
            exclude.files.has(file) &&
            !ledgerNeededFiles.has(file)
          )
            continue;
          if (members.has(file)) fileNames.push(file);
        }
        fileNames.sort(compareCodeUnits);
        records.files = select(cache.files, fileNames);
      }
      return records;
    },
  };
}
