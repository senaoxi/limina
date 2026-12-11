import ts from 'typescript';
import {
  nativeFingerprint,
  withNativeFingerprintRecords,
} from '../typescript-semantic/native-file-identity';
import { hasValidAstroContextIntegrity } from './astro-context-cache';
import { hasValidBoundedContext } from './bounded-context-validity';
import type { AnalysisSnapshot, InputDependency } from './contracts';
import { hasValidDeclarationCandidateIntegrity } from './declaration-candidate-cache';
import { analysisHash } from './identity';
import { hasResolutionReceipt } from './resolution-queries';
import { occurrenceKey } from './semantic-state';
import { physicalInputId } from './shard-codec';
import type { SnapshotRecordGroups } from './snapshot-shards';
import { hasVueModuleContextId } from './vue-identity';
import { hasValidVueQuery } from './vue-schema';

function hasBrokenDependencyList(
  inputs: SnapshotRecordGroups['inputs'],
  dependencies: readonly InputDependency[],
  verified: Set<InputDependency>,
): boolean {
  for (const dependency of dependencies) {
    if (verified.has(dependency)) continue;
    if (inputs[dependency.inputId]?.version !== dependency.expectedVersion)
      return true;
    verified.add(dependency);
  }
  return false;
}

function hasBrokenInputs(
  snapshot: SnapshotRecordGroups,
  rows: SnapshotRecordGroups,
): boolean {
  const inputs = snapshot.inputs;
  const verified = new Set<InputDependency>();
  for (const query of Object.values(rows.queries)) {
    if (hasBrokenDependencyList(inputs, query.dependencies, verified))
      return true;
  }
  for (const query of Object.values(rows.runtimeQueries)) {
    if (hasBrokenDependencyList(inputs, query.dependencies, verified))
      return true;
  }
  for (const importer of Object.values(rows.importers)) {
    if (hasBrokenDependencyList(inputs, importer.dependencies, verified))
      return true;
  }
  for (const context of Object.values(rows.contexts)) {
    if (
      hasBrokenDependencyList(inputs, context.dependencies, verified) ||
      hasBrokenDependencyList(
        inputs,
        context.environment.dependencies,
        verified,
      ) ||
      hasBrokenDependencyList(
        inputs,
        context.sharedEnvironment.dependencies,
        verified,
      )
    )
      return true;
  }
  for (const context of Object.values(rows.vueContexts)) {
    if (
      hasBrokenDependencyList(inputs, context.dependencies, verified) ||
      hasBrokenDependencyList(
        inputs,
        context.environment.dependencies,
        verified,
      )
    )
      return true;
  }
  return false;
}

function hasMissingQueryId(
  queries: SnapshotRecordGroups['queries'],
  ids: readonly string[],
): boolean {
  for (const id of ids) {
    if (queries[id] === undefined) return true;
  }
  return false;
}

function hasBrokenQueries(
  snapshot: SnapshotRecordGroups,
  rows: SnapshotRecordGroups,
): boolean {
  const queries = snapshot.queries;
  for (const importer of Object.values(rows.importers)) {
    if (hasMissingQueryId(queries, importer.queryIds)) return true;
  }
  for (const context of Object.values(rows.contexts)) {
    if (
      hasMissingQueryId(queries, context.queryIds) ||
      hasMissingQueryId(queries, context.sharedEnvironment.queryIds)
    )
      return true;
  }
  return false;
}

function hasBrokenSources(
  snapshot: SnapshotRecordGroups,
  rows: SnapshotRecordGroups,
): boolean {
  return Object.entries(rows.contexts).some(
    ([id, context]) =>
      snapshot.projects[id] === undefined ||
      Object.values(context.sources).some(
        (source) =>
          source !== null && snapshot.importers[source]?.contextId !== id,
      ),
  );
}
function hasBrokenFacts(snapshot: SnapshotRecordGroups): boolean {
  return Object.values(snapshot.importers).some(
    (importer) =>
      importer.coverage === 'complete' &&
      importer.occurrences.some(
        (record) => importer.facts[occurrenceKey(record)] === undefined,
      ),
  );
}

function hasBrokenFile(snapshot: SnapshotRecordGroups, file: string): boolean {
  const facts = snapshot.files[file];
  const input = snapshot.inputs[physicalInputId('content', file)];
  const text = input?.textVersions;
  return (
    facts.filePath !== file ||
    facts.compilerVersion !== ts.version ||
    input === undefined ||
    input.version !== facts.physicalVersion ||
    (text?.typescript ?? text?.utf8) !== facts.sourceVersion ||
    facts.requests.some((request) => request.occurrence.filePath !== file)
  );
}
function hasBrokenSourceVersion(
  snapshot: SnapshotRecordGroups,
  file: string,
  id: string | null,
): boolean {
  return id === null || hasDifferentSourceVersion(snapshot, file, id);
}
function hasBrokenContextSyntax(
  snapshot: SnapshotRecordGroups,
  context: AnalysisSnapshot['contexts'][string],
): boolean {
  if (context.native !== undefined) {
    const { inventory, snapshot: evidence } = context.native;
    const { members, syntax } = inventory;
    const files = new Set(syntax.map((entry) => entry.file));
    const sources = new Map(
      evidence.requests.map((request) => [
        request.id,
        request.sourceFile?.lexicalPath,
      ]),
    );
    return (
      files.size !== syntax.length ||
      files.size !== members.length ||
      members.some((file) => !files.has(file)) ||
      syntax.some(
        ({ file, fingerprint }) =>
          nativeFingerprint(snapshot.files[file]) !== fingerprint,
      ) ||
      inventory.modules.some(({ requestId, sourceFingerprint }) => {
        const file = sources.get(requestId);
        return (
          file === undefined ||
          snapshot.files[file]?.sourceVersion !== sourceFingerprint
        );
      })
    );
  }
  return (
    context.collection?.mode === 'programless' &&
    Object.entries(context.sources).some(([file, id]) =>
      hasBrokenSourceVersion(snapshot, file, id),
    )
  );
}
function hasBrokenSyntax(
  snapshot: SnapshotRecordGroups,
  rows: SnapshotRecordGroups,
): boolean {
  return (
    Object.keys(rows.files).some((file) => hasBrokenFile(snapshot, file)) ||
    Object.values(rows.contexts).some((context) =>
      hasBrokenContextSyntax(snapshot, context),
    )
  );
}
export function validatedSnapshot(
  snapshot: AnalysisSnapshot,
): AnalysisSnapshot | undefined {
  return hasValidSnapshotRecords(snapshot, snapshot) ? snapshot : undefined;
}

export function hasValidSnapshotRecords(
  rows: SnapshotRecordGroups,
  snapshot: SnapshotRecordGroups,
): boolean {
  return withNativeFingerprintRecords(() => {
    const decodeValues = new WeakMap<object, unknown>();
    return !(
      hasBrokenInputs(snapshot, rows) ||
      hasBrokenQueries(snapshot, rows) ||
      hasBrokenSources(snapshot, rows) ||
      hasBrokenFacts(rows) ||
      Object.values(rows.queries).some(
        (query) => !hasResolutionReceipt(query),
      ) ||
      Object.values(rows.runtimeQueries).some(
        (query) => !hasResolutionReceipt(query),
      ) ||
      Object.entries(rows.contexts).some(
        ([id, context]) =>
          !hasValidBoundedContext(context, snapshot.importers, {
            project: snapshot.projects[id],
            contextId: id,
            queries: snapshot.queries,
          }),
      ) ||
      hasBrokenSyntax(snapshot, rows) ||
      Object.entries(rows.vueContexts).some(
        ([id, context]) => !isVueRecordValid(id, context, decodeValues),
      ) ||
      Object.entries(rows.astroContexts).some(
        ([id, context]) =>
          context.configPath !== id || !hasValidAstroContextIntegrity(context),
      ) ||
      Object.entries(rows.declarationCandidates).some(
        ([id, record]) =>
          record.generatedConfig !== id ||
          !hasValidDeclarationCandidateIntegrity(record),
      )
    );
  });
}

function isVueRecordValid(
  id: string,
  context: AnalysisSnapshot['vueContexts'][string],
  decodeValues: WeakMap<object, unknown>,
): boolean {
  if (
    analysisHash(context.identity) !== id ||
    !hasVueModuleContextId(context.identity, context.moduleContextId) ||
    context.queryIds.length !== Object.keys(context.queries).length
  )
    return false;
  for (const key of context.queryIds) {
    if (context.queries[key] === undefined) return false;
  }
  for (const query of Object.values(context.queries)) {
    if (!hasValidVueQuery(query.kind, query.data, decodeValues)) return false;
  }
  const members = new Set(context.members);
  const dependencies = new Map<string, string>();
  for (const dependency of context.dependencies) {
    dependencies.set(dependency.inputId, dependency.expectedVersion);
  }
  const verifiedDependencies = new Set<InputDependency>();
  for (const resolution of Object.values(context.moduleResolutions)) {
    for (const file of resolution.members) {
      if (!members.has(file)) return false;
    }
    for (const dependency of resolution.dependencies) {
      if (verifiedDependencies.has(dependency)) continue;
      if (dependencies.get(dependency.inputId) !== dependency.expectedVersion)
        return false;
      verifiedDependencies.add(dependency);
    }
  }
  return true;
}

function hasDifferentSourceVersion(
  snapshot: SnapshotRecordGroups,
  file: string,
  id: string,
): boolean {
  return (
    snapshot.files[file]?.physicalVersion !==
    snapshot.importers[id]?.sourceVersion
  );
}
