import { isNativeTypeScriptProjectInput } from '#checkers';
import type { NativeEvidenceContext } from '../../domain/analysis/native-context';
import type {
  NativeCoverage,
  NativeFileIdentity,
} from '../../domain/analysis/native-coverage';
import type {
  NativeCompletenessPartition,
  NativeRequest,
  NativeResolution,
} from '../../domain/analysis/native-evidence';
import { freezeNativeData } from '../../domain/analysis/native-evidence-freeze';
import type { NativeCompilationObligation } from '../../domain/analysis/native-obligation';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import {
  hasSameNativeFileBinding,
  nativeFingerprint,
} from '../typescript-semantic/native-file-identity';
import { NativeProgramFrontier } from '../typescript-semantic/native-program-frontier';
import type { NativeRequestResult } from '../typescript-semantic/native-program-request-data';
import { assembleNativeSnapshot } from '../typescript-semantic/native-program-snapshot';
import { hasValidBoundedContext } from './bounded-context-validity';
import type {
  ImporterRecord,
  NativeContextRecord,
  ProjectRecord,
  ResolutionRecord,
} from './contracts';
import { analysisHash } from './identity';
import { occurrenceKey } from './semantic-state';

export interface RebindCandidate {
  record: NativeContextRecord;
  state: ProjectRecord;
  importers: [string, ImporterRecord][];
  queries: [string, ResolutionRecord][];
}

export function hasSameCoverageSemantics(
  previous: NativeCoverage,
  current: NativeCoverage,
): boolean {
  return (
    previous.state === current.state &&
    previous.completeness === current.completeness &&
    previous.members.length === current.members.length &&
    previous.gaps.length === current.gaps.length &&
    previous.members.every(
      (member, index) =>
        member.configId === current.members[index]?.configId &&
        current.members[index]?.match === 'lexical',
    ) &&
    previous.gaps.every((gap, index) => gap === current.gaps[index])
  );
}

export function queryTargetOwners(
  raw: unknown,
  frontier: NativeProgramFrontier,
): string[] | null {
  const result = raw as {
    resolvedModule?: { resolvedFileName: string };
    resolvedTypeReferenceDirective?: { resolvedFileName: string };
  };
  const target = result.resolvedModule ?? result.resolvedTypeReferenceDirective;
  if (!target?.resolvedFileName) return [];
  const { coverage } = frontier.inspect(target.resolvedFileName);
  return coverage.completeness === 'complete' &&
    (coverage.state === 'unique' || coverage.state === 'uncovered')
    ? coverage.members.map((member) => member.configId)
    : null;
}

export function hasSameOwnerList(
  previous: readonly string[] | null | undefined,
  current: readonly string[] | null,
): boolean {
  return (
    previous === undefined ||
    (previous !== null &&
      current !== null &&
      previous.length === current.length &&
      previous.every((owner, index) => owner === current[index]))
  );
}

function refreshObservedCoverage(
  candidate: RebindCandidate,
  project: TypeScriptSemanticProject,
  roots: readonly string[],
):
  | {
      frontier: NativeProgramFrontier;
      coverage: Map<string, NativeCoverage>;
    }
  | undefined {
  const index = project.workspaceSourceBoundary.sourceConfigCoverage;
  const native = candidate.record.native;
  if (index === undefined || native === undefined) return undefined;
  const { snapshot, inventory } = native;
  const frontier = new NativeProgramFrontier(
    project.sourceConfigPath ?? project.configPath,
    roots,
    index,
    project.declarationContextValidation,
  );
  const refreshed = new Map<string, NativeCoverage>();
  for (const prior of snapshot.coverage) {
    const current = frontier.inspect(prior.target.lexicalPath);
    if (
      !hasSameNativeFileBinding(prior.target, current.file) ||
      !hasSameCoverageSemantics(prior, current.coverage)
    )
      return undefined;
    refreshed.set(prior.target.lexicalPath, current.coverage);
  }
  for (const root of roots) if (!refreshed.has(root)) return undefined;
  for (const member of inventory.members)
    if (!refreshed.has(member)) return undefined;
  for (const resolution of snapshot.resolutions) {
    if (
      resolution.target !== null &&
      !refreshed.has(resolution.target.lexicalPath)
    )
      return undefined;
  }
  for (const [, query] of candidate.queries) {
    if (query.targetOwners === undefined) continue;
    if (
      !hasSameOwnerList(
        query.targetOwners,
        queryTargetOwners(query.result, frontier),
      )
    )
      return undefined;
  }
  return { frontier, coverage: refreshed };
}

function refreshFile(
  frontier: NativeProgramFrontier,
  previous: NativeFileIdentity | null,
): NativeFileIdentity | null | undefined {
  if (previous === null) return null;
  const current = frontier.identities.read(previous.lexicalPath);
  return hasSameNativeFileBinding(previous, current) ? current : undefined;
}

function rebindContext(
  oldContext: NativeEvidenceContext,
  frontier: NativeProgramFrontier,
): NativeEvidenceContext {
  const inputs = {
    ...oldContext.inputs,
    coverage: nativeFingerprint(frontier.index),
  };
  const epoch = frontier.index.inputVersion;
  return freezeNativeData({
    id: nativeFingerprint([
      inputs,
      epoch,
      oldContext.collectionId,
      oldContext.authority,
    ]),
    epoch,
    collectionId: oldContext.collectionId,
    inputs,
    authority: oldContext.authority,
  });
}

function rebindRequest(
  oldRequest: NativeRequest,
  newContext: NativeEvidenceContext,
  frontier: NativeProgramFrontier,
): NativeRequest | undefined {
  if (oldRequest.predecessorId !== null) return undefined;
  const sourceFile = refreshFile(frontier, oldRequest.sourceFile);
  if (sourceFile === undefined) return undefined;
  const entry =
    oldRequest.entry.kind === 'source'
      ? sourceFile === null
        ? undefined
        : { ...oldRequest.entry, file: sourceFile }
      : oldRequest.entry;
  if (entry === undefined) return undefined;
  const id = nativeFingerprint([
    newContext.id,
    sourceFile?.lexicalPath,
    entry.kind === 'source' ? entry.position : -1,
    oldRequest.channel,
    oldRequest.specifier,
    oldRequest.resolutionMode === null
      ? undefined
      : Number(oldRequest.resolutionMode),
  ]);
  return {
    ...oldRequest,
    id,
    consumerContextId: newContext.id,
    origin: {
      source: 'typescript-observation',
      family: 'typescript',
      context: newContext,
    },
    sourceFile,
    entry,
  };
}

function rebindEntries(
  oldRequests: readonly NativeRequest[],
  oldResolutions: readonly NativeResolution[],
  newContext: NativeEvidenceContext,
  frontier: NativeProgramFrontier,
):
  | {
      entries: NativeRequestResult[];
      requestIdMap: Map<string, string>;
      requestsById: Map<string, NativeRequest>;
      resolutionsById: Map<string, NativeResolution>;
    }
  | undefined {
  const requestIdMap = new Map<string, string>();
  const requestsById = new Map<string, NativeRequest>();
  const oldResolutionById = new Map(
    oldResolutions.map((resolution) => [resolution.requestId, resolution]),
  );
  const resolutionsById = new Map<string, NativeResolution>();
  const entries: NativeRequestResult[] = [];
  for (const oldRequest of oldRequests) {
    const request = rebindRequest(oldRequest, newContext, frontier);
    const oldResolution = oldResolutionById.get(oldRequest.id);
    if (
      request === undefined ||
      oldResolution === undefined ||
      requestIdMap.has(oldRequest.id) ||
      requestsById.has(request.id)
    )
      return undefined;
    const target = refreshFile(frontier, oldResolution.target);
    if (target === undefined) return undefined;
    const resolution: NativeResolution = {
      ...oldResolution,
      requestId: request.id,
      target,
      evidenceIds: [request.id],
    };
    requestIdMap.set(oldRequest.id, request.id);
    requestsById.set(request.id, request);
    resolutionsById.set(request.id, resolution);
    entries.push({ request, resolution });
  }
  return { entries, requestIdMap, requestsById, resolutionsById };
}

function rebindObligations(
  oldObligations: readonly NativeCompilationObligation[],
  oldContextId: string,
  newContext: NativeEvidenceContext,
  requestIdMap: ReadonlyMap<string, string>,
):
  | {
      obligations: NativeCompilationObligation[];
      byRequestId: Map<string, NativeCompilationObligation>;
    }
  | undefined {
  const obligations: NativeCompilationObligation[] = [];
  const byRequestId = new Map<string, NativeCompilationObligation>();
  for (const oldObligation of oldObligations) {
    if (oldObligation.requestIds.length !== 1) return undefined;
    const oldRequestId = oldObligation.requestIds[0]!;
    const newRequestId = requestIdMap.get(oldRequestId);
    if (newRequestId === undefined) return undefined;
    let existence = oldObligation.existence;
    if (existence.state !== 'unknown') {
      if (
        existence.proof.kind !== 'audited-rule' ||
        existence.proof.evidenceId !== oldRequestId ||
        existence.proof.contextId !== oldContextId
      )
        return undefined;
      existence = {
        ...existence,
        proof: {
          ...existence.proof,
          evidenceId: newRequestId,
          contextId: newContext.id,
        },
      };
    }
    let structure = oldObligation.structure;
    if (structure.state === 'satisfied' || structure.state === 'unsatisfied') {
      structure = {
        ...structure,
        contextId: newContext.id,
        evidenceId: nativeFingerprint([
          newRequestId,
          structure.state === 'unsatisfied'
            ? undefined
            : structure.mapping.redirectEvidenceIds,
        ]),
      };
    }
    const obligation: NativeCompilationObligation = {
      ...oldObligation,
      id: nativeFingerprint(['compilation-obligation', newRequestId]),
      consumerContextId: newContext.id,
      requestIds: [newRequestId],
      existence,
      structure,
    };
    obligations.push(obligation);
    byRequestId.set(newRequestId, obligation);
  }
  return { obligations, byRequestId };
}

function rebindCompleteness(
  oldCompleteness: readonly NativeCompletenessPartition[],
  newContextId: string,
  requestIdMap: ReadonlyMap<string, string>,
): NativeCompletenessPartition[] {
  return oldCompleteness.map((partition) => {
    const newId = requestIdMap.get(partition.entryId);
    return newId === undefined
      ? { ...partition, contextId: newContextId }
      : {
          ...partition,
          contextId: newContextId,
          entryId: newId,
          evidenceIds: [newId],
        };
  });
}

function rebindImporters(
  importers: readonly [string, ImporterRecord][],
  requestIdMap: ReadonlyMap<string, string>,
  requestsById: ReadonlyMap<string, NativeRequest>,
  resolutionsById: ReadonlyMap<string, NativeResolution>,
  obligationsByRequestId: ReadonlyMap<string, NativeCompilationObligation>,
  frontier: NativeProgramFrontier,
):
  | {
      importers: [string, ImporterRecord][];
      occurrenceFingerprints: Map<string, string>;
    }
  | undefined {
  const occurrenceFingerprints = new Map<string, string>();
  const rebound: [string, ImporterRecord][] = [];
  for (const [key, importer] of importers) {
    const facts: Record<string, NativeDependencyFact> = {};
    for (const occurrence of importer.occurrences) {
      const occKey = occurrenceKey(occurrence);
      const oldFact = importer.facts[occKey];
      const oldEvidence = oldFact?.nativeEvidence;
      if (oldFact === undefined || oldEvidence === undefined) return undefined;
      const newRequestId = requestIdMap.get(oldEvidence.requestId);
      if (newRequestId === undefined) return undefined;
      const request = requestsById.get(newRequestId);
      const resolution = resolutionsById.get(newRequestId);
      if (request === undefined || resolution === undefined) return undefined;
      const coverage =
        resolution.target === null
          ? null
          : frontier.inspect(resolution.target.lexicalPath).coverage;
      const obligation = obligationsByRequestId.get(newRequestId) ?? null;
      facts[occKey] = {
        ...oldFact,
        nativeEvidence: {
          requestId: newRequestId,
          origin: request.origin,
          coverage,
          obligation,
        },
      };
      occurrenceFingerprints.set(
        newRequestId,
        nativeFingerprint([request, occurrence]),
      );
    }
    rebound.push([key, { ...importer, facts }]);
  }
  return { importers: rebound, occurrenceFingerprints };
}

function rebindInventory(
  oldInventory: NonNullable<NativeContextRecord['native']>['inventory'],
  requestIdMap: ReadonlyMap<string, string>,
  occurrenceFingerprints: ReadonlyMap<string, string>,
): NonNullable<NativeContextRecord['native']>['inventory'] | undefined {
  const modules = oldInventory.modules.map((entry) => ({
    ...entry,
    requestId: requestIdMap.get(entry.requestId)!,
  }));
  const paths = oldInventory.paths.map((entry) => ({
    ...entry,
    requestId: requestIdMap.get(entry.requestId)!,
  }));
  const loads = oldInventory.loads.map((entry) => ({
    ...entry,
    requestId: requestIdMap.get(entry.requestId)!,
  }));
  const occurrences = oldInventory.occurrences.map((entry) => {
    const requestId = requestIdMap.get(entry.requestId)!;
    return { requestId, fingerprint: occurrenceFingerprints.get(requestId)! };
  });
  if (
    modules.some((entry) => entry.requestId === undefined) ||
    paths.some((entry) => entry.requestId === undefined) ||
    loads.some((entry) => entry.requestId === undefined) ||
    occurrences.some(
      (entry) =>
        entry.requestId === undefined || entry.fingerprint === undefined,
    )
  )
    return undefined;
  const inclusions =
    oldInventory.inclusions === undefined
      ? undefined
      : {
          projectReferences: oldInventory.inclusions.projectReferences,
          requests: oldInventory.inclusions.requests.map((entry) => ({
            ...entry,
            requestId: requestIdMap.get(entry.requestId)!,
          })),
        };
  if (inclusions?.requests.some((entry) => entry.requestId === undefined))
    return undefined;
  return freezeNativeData({
    modules,
    paths,
    ...(inclusions !== undefined && { inclusions }),
    members: oldInventory.members,
    syntax: oldInventory.syntax,
    occurrences,
    loads,
    roots: oldInventory.roots,
  });
}

/**
 * Rebinds a clean coverage-bounded Native context to a new workspace-wide
 * SourceConfigCoverageIndex without creating a TypeScript Program when every
 * observed file binding and Coverage result stays semantically identical.
 */
export function rebindNativeContextToCoverage(
  candidate: RebindCandidate,
  project: TypeScriptSemanticProject,
  contextId: string,
): RebindCandidate | undefined {
  const native = candidate.record.native;
  if (native === undefined || project.admissionMode !== 'coverage-bounded')
    return undefined;
  const oldContext = native.snapshot.contexts[0];
  if (oldContext === undefined || native.snapshot.contexts.length !== 1)
    return undefined;
  const roots = project.fileNames.filter(isNativeTypeScriptProjectInput);
  const refreshed = refreshObservedCoverage(candidate, project, roots);
  if (refreshed === undefined) return undefined;
  const { frontier, coverage } = refreshed;
  const newContext = rebindContext(oldContext, frontier);
  const entries = rebindEntries(
    native.snapshot.requests,
    native.snapshot.resolutions,
    newContext,
    frontier,
  );
  if (entries === undefined) return undefined;
  const obligations = rebindObligations(
    native.snapshot.obligations,
    oldContext.id,
    newContext,
    entries.requestIdMap,
  );
  if (obligations === undefined) return undefined;
  const completeness = rebindCompleteness(
    native.snapshot.completeness,
    newContext.id,
    entries.requestIdMap,
  );
  const snapshot = freezeNativeData(
    assembleNativeSnapshot({
      context: newContext,
      frontier,
      coverage: coverage.values().toArray(),
      entries: entries.entries,
      projectReferences: project.projectReferences ?? [],
      roots,
      completeness,
      failures: [],
      obligations: obligations.obligations,
    }),
  );
  const importers = rebindImporters(
    candidate.importers,
    entries.requestIdMap,
    entries.requestsById,
    entries.resolutionsById,
    obligations.byRequestId,
    frontier,
  );
  if (importers === undefined) return undefined;
  const inventory = rebindInventory(
    native.inventory,
    entries.requestIdMap,
    importers.occurrenceFingerprints,
  );
  if (inventory === undefined) return undefined;
  const record: NativeContextRecord = {
    ...candidate.record,
    native: {
      ...native,
      snapshot,
      inventory,
      boundaryIdentity: project.workspaceSourceBoundary.identity,
    },
    sharedEnvironment: {
      ...candidate.record.sharedEnvironment,
      version: analysisHash(snapshot.contexts),
    },
  };
  if (
    !hasValidBoundedContext(record, Object.fromEntries(importers.importers), {
      project: candidate.state,
      contextId,
      queries: Object.fromEntries(candidate.queries),
    })
  )
    return undefined;
  return {
    record,
    state: candidate.state,
    importers: importers.importers,
    queries: candidate.queries,
  };
}
