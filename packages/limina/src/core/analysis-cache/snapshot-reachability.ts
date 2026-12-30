import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { isAnalysisRecord } from './analysis-record-origin';
import type { AnalysisSnapshot, InputDependency } from './contracts';
import { analysisHash } from './identity';
import {
  moduleProjectionScope,
  readModuleProjection,
} from './module-projection-records';
import type { NativeAnalysisCache } from './native-cache';
import type { InvocationAnchors } from './project-row-page';
import { analysisRecordEntries } from './record-iteration';
import { physicalInputId } from './shard-codec';
import {
  emptyRecords,
  type ReusableSourceBlock,
  snapshotGroups,
  type SnapshotLedgerExclude,
  type SnapshotRecordGroups,
  type SnapshotScopes,
} from './snapshot-shards';
import {
  storedSourceScopeSummaries,
  type StoredSourceScopeSummary,
} from './stored-scope-summary';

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

  const previousSummaries = storedSourceScopeSummaries(cache.previous);
  const untouchedScopes = new Map<string, StoredSourceScopeSummary>();
  const seenNativeScopes = new Set<string>();

  for (const scope of cache.currentRecordScopes()) {
    if (scope !== null) seenNativeScopes.add(scope);
    const summary =
      scope === null ? undefined : previousSummaries?.scopes.get(scope);
    if (
      scope !== null &&
      summary !== undefined &&
      cache.matchesPreviousScope(scope, summary)
    ) {
      untouchedScopes.set(scope, summary);
      const keys = scopeKeys(scopes, scope);
      keys.contexts = [...summary.keys.contexts];
      keys.projects = [...summary.keys.projects];
      keys.importers = [...summary.keys.importers];
      keys.queries = [...summary.keys.queries];
      addIds(used, keys.queries);
      addIds(members, summary.members);
      addIds(referenced, summary.referencedInputs);
      continue;
    }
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
  if (previousSummaries !== undefined) {
    for (const [scope, summary] of previousSummaries.scopes) {
      if (
        !seenNativeScopes.has(scope) &&
        summary.keys.contexts.size === 0 &&
        summary.keys.projects.size === 0 &&
        summary.keys.importers.size === 0 &&
        summary.keys.queries.size === 0
      ) {
        untouchedScopes.set(scope, summary);
      }
    }
  }
  for (const keys of scopes.values())
    keys.queries = keys.queries?.filter((id) => used.has(id));
  // The readScope closure can keep the filter's lexical environment alive.
  // Surviving IDs are now owned by the ordered scope keys.
  used.clear();
  const sourceConfigs = cache.sourceConfigProjections.snapshotRecords();
  for (const id of Object.keys(sourceConfigs))
    scopeKeys(scopes, id).sourceConfigs = [id];
  const astroContexts = cache.astro.snapshotRecords();
  for (const [id, row] of Object.entries(astroContexts))
    (scopeKeys(scopes, row.configPath).astroContexts ??= []).push(id);
  const declarationCandidates = cache.declarationCandidates.snapshotRecords();
  for (const [id, row] of Object.entries(declarationCandidates))
    (scopeKeys(scopes, row.sourceConfig).declarationCandidates ??= []).push(id);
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
  // A sibling's resolution query can own a shared base in the old snapshot.
  // Both a new block and a reused block must cover this project's closure.
  function configInputs(scope: string): string[] {
    return (cache.configClosures.get(scope) ?? []).map((file) =>
      physicalInputId('config-mtime', normalizeAbsolutePath(file)),
    );
  }
  return {
    projectScopes: orderedProjects(scopes),
    configInputs,
    resolveInput(id) {
      return cache.inputs.records[id];
    },
    resolveFile(file) {
      return cache.files[file];
    },
    checkUnchangedScope(
      scope: string,
      previous: AnalysisSnapshot,
    ): Readonly<Record<Group, number>> | null | undefined {
      if (!untouchedScopes.has(scope)) return undefined;
      const keys = scopes.get(scope) ?? {};
      const sourceConfigIds = keys.sourceConfigs ?? [];
      for (const id of sourceConfigIds) {
        if (!isAnalysisRecord(previous.sourceConfigs, id, sourceConfigs[id]))
          return null;
      }
      const vueContextIds = keys.vueContexts ?? [];
      for (const id of vueContextIds) {
        if (!isAnalysisRecord(previous.vueContexts, id, cache.vue.records[id]))
          return null;
      }
      const astroContextIds = keys.astroContexts ?? [];
      for (const id of astroContextIds) {
        if (!isAnalysisRecord(previous.astroContexts, id, astroContexts[id]))
          return null;
      }
      const runtimeQueryIds = keys.runtimeQueries ?? [];
      for (const id of runtimeQueryIds) {
        if (
          !isAnalysisRecord(
            previous.runtimeQueries,
            id,
            cache.runtimeQueries[id],
          )
        )
          return null;
      }
      const moduleProjectionIds = keys.moduleProjections ?? [];
      for (const id of moduleProjectionIds) {
        if (
          !isAnalysisRecord(
            previous.moduleProjections,
            id,
            readModuleProjection(cache.moduleProjections, id),
          )
        )
          return null;
      }
      const declarationCandidateIds = keys.declarationCandidates ?? [];
      for (const id of declarationCandidateIds) {
        if (
          !isAnalysisRecord(
            previous.declarationCandidates,
            id,
            declarationCandidates[id],
          )
        )
          return null;
      }
      return {
        inputs: 0,
        files: 0,
        contexts: keys.contexts?.length ?? 0,
        projects: keys.projects?.length ?? 0,
        importers: keys.importers?.length ?? 0,
        queries: keys.queries?.length ?? 0,
        sourceConfigs: sourceConfigIds.length,
        vueContexts: vueContextIds.length,
        astroContexts: astroContextIds.length,
        runtimeQueries: runtimeQueryIds.length,
        moduleProjections: moduleProjectionIds.length,
        declarationCandidates: declarationCandidateIds.length,
      };
    },
    readProjScope(scope: string): SnapshotRecordGroups {
      const keys = scopes.get(scope) ?? {};
      const records = emptyRecords();
      records.runtimeQueries = select(
        cache.runtimeQueries,
        keys.runtimeQueries,
      );
      records.moduleProjections = Object.fromEntries(
        (keys.moduleProjections ?? []).map((id) => [
          id,
          readModuleProjection(cache.moduleProjections, id)!,
        ]),
      );
      records.declarationCandidates = select(
        declarationCandidates,
        keys.declarationCandidates,
      );
      return records;
    },
    readUntouchedSrcBlock(scope: string): ReusableSourceBlock | undefined {
      const summary = untouchedScopes.get(scope);
      const previous = cache.previous;
      if (
        summary === undefined ||
        previous === undefined ||
        previousSummaries === undefined ||
        summary.block === undefined
      )
        return undefined;
      const keys = scopes.get(scope) ?? {};
      const vueContextIds = keys.vueContexts ?? [];
      if (vueContextIds.length !== summary.vueContextIds.length)
        return undefined;
      for (const id of vueContextIds) {
        if (
          !summary.vueContextIds.includes(id) ||
          !isAnalysisRecord(previous.vueContexts, id, cache.vue.records[id])
        )
          return undefined;
      }
      const sourceConfigIds = keys.sourceConfigs ?? [];
      if (sourceConfigIds.length !== summary.sourceConfigIds.length)
        return undefined;
      for (const id of sourceConfigIds) {
        if (
          !summary.sourceConfigIds.includes(id) ||
          !isAnalysisRecord(previous.sourceConfigs, id, sourceConfigs[id])
        )
          return undefined;
      }
      const astroContextIds = keys.astroContexts ?? [];
      if (astroContextIds.length !== summary.astroContextIds.length)
        return undefined;
      for (const id of astroContextIds) {
        if (
          !summary.astroContextIds.includes(id) ||
          !isAnalysisRecord(previous.astroContexts, id, astroContexts[id])
        )
          return undefined;
      }
      const expectedInputs = new Set<string>();
      const paths = new Set<string>();
      const areReferencedInputsCurrent = (ids: readonly string[]): boolean => {
        for (const id of ids) {
          if (expectedInputs.has(id)) continue;
          const input = cache.inputs.records[id];
          if (input === undefined) continue;
          if (
            !summary.shardInputs.has(id) ||
            !isAnalysisRecord(previous.inputs, id, input)
          )
            return false;
          expectedInputs.add(id);
          paths.add(input.path);
        }
        return true;
      };
      if (
        !areReferencedInputsCurrent(summary.referencedInputs) ||
        !areReferencedInputsCurrent(summary.vueReferencedInputs) ||
        !areReferencedInputsCurrent(configInputs(scope))
      )
        return undefined;
      const expectedFiles = new Set<string>();
      const seenMembers = new Set<string>();
      const areMembersCurrent = (memberList: readonly string[]): boolean => {
        for (const member of memberList) {
          if (seenMembers.has(member)) continue;
          seenMembers.add(member);
          const file = cache.files[member];
          if (file !== undefined) {
            if (
              !summary.shardFiles.has(member) ||
              !isAnalysisRecord(previous.files, member, file)
            )
              return false;
            expectedFiles.add(member);
          }
          for (const kind of ['content', 'binding'] as const) {
            const id = JSON.stringify(['physical', kind, member]);
            if (expectedInputs.has(id)) continue;
            const input = cache.inputs.records[id];
            if (input === undefined) continue;
            if (
              !summary.shardInputs.has(id) ||
              !isAnalysisRecord(previous.inputs, id, input)
            )
              return false;
            expectedInputs.add(id);
          }
        }
        return true;
      };
      if (
        !areMembersCurrent(summary.members) ||
        !areMembersCurrent(summary.vueMembers)
      )
        return undefined;
      for (const filePath of paths) {
        const bindingId = JSON.stringify(['physical', 'binding', filePath]);
        if (expectedInputs.has(bindingId)) continue;
        const binding = cache.inputs.records[bindingId];
        if (binding === undefined) continue;
        if (
          !summary.shardInputs.has(bindingId) ||
          !isAnalysisRecord(previous.inputs, bindingId, binding)
        )
          return undefined;
        expectedInputs.add(bindingId);
      }
      if (
        expectedInputs.size !== summary.shardInputs.size ||
        expectedFiles.size !== summary.shardFiles.size
      )
        return undefined;
      const bytes = previousSummaries.readBlockBytes(summary.block.digest);
      if (bytes === undefined || bytes.length !== summary.block.bytes)
        return undefined;
      return {
        block: { reference: summary.block, bytes },
        emittedInputs: summary.shardInputs,
        emittedFiles: summary.shardFiles,
        coverageIndexes: summary.coverageIndexes,
      };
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
      records.astroContexts = select(astroContexts, keys.astroContexts);
      records.sourceConfigs = select(sourceConfigs, keys.sourceConfigs);
      records.moduleProjections = Object.fromEntries(
        (keys.moduleProjections ?? []).map((id) => [
          id,
          readModuleProjection(cache.moduleProjections, id)!,
        ]),
      );
      records.declarationCandidates = select(
        declarationCandidates,
        keys.declarationCandidates,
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
