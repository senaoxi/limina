import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';
import { nativeCollectionStatus } from '../../domain/analysis/native-collection';
import type { NativeEvidenceContext } from '../../domain/analysis/native-context';
import type {
  NativeEvidenceSnapshot,
  NativeResolution,
} from '../../domain/analysis/native-evidence';
import {
  type NativeCompilationObligation,
  summarizeCompilationObligation,
} from '../../domain/analysis/native-obligation';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { nativeHostContract } from '../typescript-semantic/compiler-path-key';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { BoundedEvidenceIndex } from './bounded-evidence-index';
import { hasCompleteBoundedInventory } from './bounded-inventory-validity';
import { hasBoundCompilerObservations } from './bounded-observation-validity';
import { hasBoundedQueryReceipts } from './bounded-query-receipts';
import type {
  ImporterRecord,
  NativeContextRecord,
  ProjectRecord,
  ResolutionRecord,
} from './contracts';

function hasBoundPathSelections(
  snapshot: NativeEvidenceSnapshot,
  index: BoundedEvidenceIndex,
): boolean {
  return snapshot.requests
    .filter((request) => request.channel === 'path-directive')
    .every((request) => {
      const resolution = index.resolutions.get(request.id);
      if (resolution?.pathSelection === undefined) return false;
      if (resolution.pathSelection.state !== 'selected') {
        return resolution.target === null;
      }
      const firstPresent = resolution.pathSelection.candidates.find(
        (candidate) => candidate.present,
      );
      return (
        firstPresent !== undefined &&
        resolution.state === 'resolved' &&
        firstPresent.lexicalPath === resolution.pathSelection.logicalTarget &&
        firstPresent.physicalPath === resolution.target?.lexicalPath
      );
    });
}

/**
Storage checksums protect bytes; these joins protect their context meaning.
An old/partial DTO cannot obtain the new producer's consumer qualification.
*/
export function hasValidBoundedContext(
  record: NativeContextRecord,
  importers: Record<string, ImporterRecord>,
  binding: {
    project: ProjectRecord | undefined;
    contextId: string;
    queries: Record<string, ResolutionRecord>;
  },
): boolean {
  return record.native === undefined
    ? record.project.admissionMode !== 'coverage-bounded'
    : hasQualifiedBoundedInventory(record, importers, binding);
}

function hasQualifiedBoundedInventory(
  record: NativeContextRecord,
  importers: Record<string, ImporterRecord>,
  binding: {
    project: ProjectRecord | undefined;
    contextId: string;
    queries: Record<string, ResolutionRecord>;
  },
): boolean {
  const index = new BoundedEvidenceIndex(record.native!.snapshot);
  return (
    hasBoundedQueryReceipts(
      record,
      binding.contextId,
      importers,
      binding.queries,
    ) &&
    hasValidBoundedProof(record, index) &&
    hasBoundCompilerObservations(record, importers) &&
    [
      hasCompleteBoundedInventory({ record, importers, ...binding }),
      hasValidBoundedFacts(record, importers, index),
    ].every(Boolean)
  );
}

function hasValidBoundedProof(
  record: NativeContextRecord,
  index: BoundedEvidenceIndex,
): boolean {
  const snapshot = record.native!.snapshot;
  return (
    [snapshot.contexts.length, snapshot.coverageIndexes.length].every(
      (length) => length === 1,
    ) && hasConsistentBoundedProof(record, index)
  );
}

function isSameNativeValue(left: unknown, right: unknown): boolean {
  return (
    left === right ||
    isDeepStrictEqual(left, right) ||
    nativeFingerprint(left) === nativeFingerprint(right)
  );
}

function hasConsistentBoundedProof(
  record: NativeContextRecord,
  index: BoundedEvidenceIndex,
): boolean {
  const snapshot = record.native!.snapshot;
  const context = snapshot.contexts[0]!;
  if (
    record.project.admissionMode !== 'coverage-bounded' ||
    context.authority.phase !== record.project.analysisBinding?.phase ||
    (record.complete && !hasCompletedCollection(record)) ||
    !hasCompleteResolutions(record) ||
    !hasBoundPathSelections(snapshot, index) ||
    context.id !==
      nativeFingerprint([
        context.inputs,
        context.epoch,
        context.collectionId,
        context.authority,
      ]) ||
    !hasMatchingProjectInputs(record, context)
  )
    return false;
  let contextFingerprint: string | undefined;
  return (
    snapshot.requests.every(
      (request) =>
        request.consumerContextId === context.id &&
        (request.origin.context === context ||
          isDeepStrictEqual(request.origin.context, context) ||
          nativeFingerprint(request.origin.context) ===
            (contextFingerprint ??= nativeFingerprint(context))),
    ) && hasBoundObligations(record, context, index)
  );
}

function hasCompletedCollection(record: NativeContextRecord): boolean {
  const status = nativeCollectionStatus(record.native!.snapshot);
  return (
    status.execution === 'completed' &&
    status.traversal === 'complete-within-boundary'
  );
}

function hasCompleteResolutions(record: NativeContextRecord): boolean {
  const { requests, resolutions } = record.native!.snapshot;
  const ids = new Set(requests.map((request) => request.id));
  const resolved = new Set(
    resolutions.map((resolution) => resolution.requestId),
  );
  return [
    ids.size === requests.length,
    resolved.size === resolutions.length,
    ids.size === resolved.size,
    resolved.isSubsetOf(ids),
  ].every(Boolean);
}

function hasMatchingProjectInputs(
  record: NativeContextRecord,
  context: NativeEvidenceContext,
): boolean {
  const { project } = record;
  const { inputs } = context;
  return (
    inputs.config === project.configPath &&
    inputs.compilationScope ===
      (project.compilationObligationScope ?? 'source-options') &&
    inputs.typescriptVersion === ts.version &&
    inputs.hostContract === nativeHostContract() &&
    inputs.coverage ===
      nativeFingerprint(record.native!.snapshot.coverageIndexes[0]) &&
    inputs.roots === nativeFingerprint(project.fileNames) &&
    inputs.options ===
      nativeFingerprint(effectiveCompilerOptions(project.options)) &&
    inputs.rawReferences === nativeFingerprint(project.projectReferences ?? [])
  );
}

function hasValidBoundedFacts(
  record: NativeContextRecord,
  importers: Record<string, ImporterRecord>,
  index: BoundedEvidenceIndex,
): boolean {
  return Object.values(record.sources).every((source) => {
    if (source === null) return false;
    const importer = importers[source];
    return (
      importer !== undefined &&
      Object.values(importer.facts).every((fact) =>
        hasValidBoundedFact(fact, index),
      )
    );
  });
}

function hasValidBoundedFact(
  fact: NativeDependencyFact,
  index: BoundedEvidenceIndex,
): boolean {
  const evidence = fact.nativeEvidence;
  if (evidence === undefined) return false;
  const request = index.requests.get(evidence.requestId);
  const resolution = index.resolutions.get(evidence.requestId);
  if ([request, resolution].includes(undefined)) return false;
  return hasMatchingFactEvidence(
    {
      evidence,
      request: request!,
      resolution: resolution!,
      fact,
    },
    index,
  );
}

function hasMatchingFactEvidence(
  input: {
    evidence: NonNullable<NativeDependencyFact['nativeEvidence']>;
    request: NonNullable<
      NativeContextRecord['native']
    >['snapshot']['requests'][number];
    resolution: NativeResolution;
    fact: NativeDependencyFact;
  },
  index: BoundedEvidenceIndex,
): boolean {
  const { evidence, request, resolution, fact } = input;
  const expectedCoverage =
    resolution.target === null ? null : index.coverage(resolution.target);
  return (
    hasMatchingResolvedTarget(resolution, fact) &&
    isSameNativeValue(request.origin, evidence.origin) &&
    isSameNativeValue(evidence.coverage, expectedCoverage) &&
    hasMatchingObligation(index, evidence) &&
    hasProvenReferenceRequirement(fact)
  );
}

function hasProvenReferenceRequirement(fact: NativeDependencyFact): boolean {
  const obligation = fact.nativeEvidence!.obligation;
  const isRequired =
    obligation !== null &&
    summarizeCompilationObligation(obligation) === 'required';
  if (!isRequired) return fact.referenceRequirement === null;
  const requirement = fact.referenceRequirement;
  return (
    requirement !== null &&
    requirement.kind === 'compiler-membership' &&
    requirement.targetFileName === fact.resolution.target?.resolvedFileName
  );
}

function hasMatchingResolvedTarget(
  resolution: NativeResolution,
  fact: NativeDependencyFact,
): boolean {
  const observed =
    resolution.target === null ? null : resolution.target.lexicalPath;
  const retained =
    fact.resolution.target === null
      ? null
      : fact.resolution.target.resolvedFileName;
  return observed === retained;
}

function hasMatchingObligation(
  index: BoundedEvidenceIndex,
  evidence: NonNullable<NativeDependencyFact['nativeEvidence']>,
): boolean {
  const expected = index.obligations.get(evidence.requestId) ?? null;
  return isSameNativeValue(expected, evidence.obligation);
}

function hasBoundObligations(
  record: NativeContextRecord,
  context: NativeEvidenceContext,
  index: BoundedEvidenceIndex,
): boolean {
  const { obligations, requests } = record.native!.snapshot;
  const ids = obligations.flatMap((obligation) => obligation.requestIds);
  return (
    ids.length === requests.length &&
    new Set(ids).size === ids.length &&
    obligations.every((obligation) =>
      hasBoundObligation({ record, index }, context, obligation),
    )
  );
}

function hasBoundObligation(
  input: { record: NativeContextRecord; index: BoundedEvidenceIndex },
  context: NativeEvidenceContext,
  obligation: NativeCompilationObligation,
): boolean {
  const { record, index } = input;
  // This adapter emits one audited occurrence per obligation. Generic compiler
  // observation identities belong to a different producer provenance contract.
  if (obligation.requestIds.length !== 1) return false;
  const requestId = obligation.requestIds[0]!;
  return [
    index.requests.get(requestId)?.consumerContextId === context.id,
    obligation.id === nativeFingerprint(['compilation-obligation', requestId]),
    obligation.consumerContextId === context.id,
    obligation.consumerConfigId === context.inputs.config,
    obligation.rawReferenceFingerprint === context.inputs.rawReferences,
    hasBoundExistence(obligation),
    hasBoundTarget(record, obligation, index),
  ].every(Boolean);
}

function hasBoundTarget(
  record: NativeContextRecord,
  obligation: NativeCompilationObligation,
  index: BoundedEvidenceIndex,
): boolean {
  // A compiler Reference Map endpoint can legitimately differ from Coverage.
  // Without references, a claimed endpoint must come from this resolution.
  return (
    [
      obligation.targetConfigId === null,
      (record.project.projectReferences ?? []).length > 0,
    ].some(Boolean) || hasCoveredTarget(obligation, index)
  );
}

function hasCoveredTarget(
  obligation: NativeCompilationObligation,
  index: BoundedEvidenceIndex,
): boolean {
  const resolution = index.resolutions.get(obligation.requestIds[0]!);
  if (resolution?.target == null) return false;
  const coverage = index.coverage(resolution.target);
  return (
    coverage.state === 'unique' &&
    coverage.members[0]!.configId === obligation.targetConfigId
  );
}

function hasBoundExistence(obligation: NativeCompilationObligation): boolean {
  const existence = obligation.existence;
  if (existence.state === 'unknown') return true;
  return [
    existence.proof.kind === 'audited-rule',
    existence.proof.evidenceId === obligation.requestIds[0],
    existence.proof.contextId === obligation.consumerContextId,
  ].every(Boolean);
}
