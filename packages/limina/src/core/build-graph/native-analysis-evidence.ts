import { appendRecords } from '#utils/collections';
import { workflowMode } from '#utils/workflow-mode';
import {
  nativeCollectionStatus,
  type NativeCollectionStatus,
} from '../../domain/analysis/native-collection';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import {
  type NativeReferenceProjection,
  projectNativeReferences,
} from '../../domain/analysis/native-reference-projection';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import { bindEvidenceEntry } from './evidence-reader';
import {
  archivedNativeAnalysisEntry,
  type ArchivedNativeSnapshot,
  isSameNativeAnalysisSnapshot,
  nativeQueries,
  packUnpublishedOutputEvidence,
} from './native-analysis-payload';
import { inactiveObligationIds } from './native-evidence-queries';
import type { DependencyAnalysisResult } from './types';

export interface NativeAnalysisEvidence {
  readonly snapshot: NativeEvidenceSnapshot;
  readonly collection: NativeCollectionStatus;
  readonly referenceProjection: NativeReferenceProjection;
}

const archivedEntries = new WeakMap<
  ArchivedNativeSnapshot,
  NativeAnalysisEvidence
>();

export function archiveNativeAnalysisEntry(
  snapshot: NativeEvidenceSnapshot,
  archive: ArchivedNativeSnapshot,
  collection: NativeCollectionStatus,
): NativeAnalysisEvidence {
  const retained = archivedEntries.get(archive);
  if (retained !== undefined) return retained;
  const entry = archivedNativeAnalysisEntry(archive, collection, snapshot);
  archivedEntries.set(archive, entry);
  return entry;
}

export function retainNativeEntry(
  analysis: DependencyAnalysisResult,
  entry: NativeAnalysisEvidence,
): void {
  if (analysis.nativeEvidence?.includes(entry)) return;
  (analysis.nativeEvidence ??= []).push(entry);
  analysis.complete &&=
    effectiveNativeCollection(analysis, entry, entry.collection)
      .compilationRelations === 'determined';
}

export function retainArchivedNativeAnalysis(
  analysis: DependencyAnalysisResult,
  archive: ArchivedNativeSnapshot,
): void {
  const entry = archivedEntries.get(archive);
  if (entry !== undefined) {
    retainNativeEntry(analysis, entry);
    return;
  }
  const snapshot = archive.readTransient();
  if (
    analysis.nativeEvidence?.some((entry) =>
      isSameNativeAnalysisSnapshot(entry, snapshot),
    )
  )
    return;
  const collection = nativeCollectionStatus(snapshot);
  (analysis.nativeEvidence ??= []).push(
    archiveNativeAnalysisEntry(snapshot, archive, collection),
  );
  analysis.complete &&=
    effectiveNativeCollection(analysis, () => snapshot, collection)
      .compilationRelations === 'determined';
}

/**
These graph paths leave the current preparation and expose raw proof roots.
*/
export function markPublishedNativeAnalysis(
  analysis: DependencyAnalysisResult,
  caches: ProjectDependencyCaches,
): void {
  const { nativeObservations } = caches;
  if (nativeObservations === undefined) return;
  const evidence = analysis.nativeEvidence ?? [];
  for (const entry of evidence) {
    const property = Object.getOwnPropertyDescriptor(entry, 'snapshot');
    if (property !== undefined && 'value' in property)
      nativeObservations.markPublished(
        property.value as NativeEvidenceSnapshot,
      );
  }
}

/**
Keep original records independently of filtering/decisions in legacy views.
*/
export function retainNativeAnalysis(
  analysis: DependencyAnalysisResult | undefined,
  snapshot: NativeEvidenceSnapshot | undefined,
  unpublishedOutputConfig?: string,
): void {
  if (analysis === undefined || snapshot === undefined) return;
  const collected = nativeCollectionStatus(snapshot);
  analysis.nativeEvidence ??= [];
  if (
    analysis.nativeEvidence.some((entry) =>
      isSameNativeAnalysisSnapshot(entry, snapshot),
    )
  )
    return;
  const packed =
    unpublishedOutputConfig === undefined
      ? undefined
      : packUnpublishedOutputEvidence(
          snapshot,
          collected,
          unpublishedOutputConfig,
        );
  const entry = packed ?? {
    snapshot,
    collection: collected,
    referenceProjection: projectNativeReferences(snapshot),
  };
  if (packed === undefined && workflowMode() !== 'legacy')
    bindEvidenceEntry(entry, snapshot);
  analysis.nativeEvidence.push(entry);
  analysis.complete &&=
    effectiveNativeCollection(analysis, () => snapshot, collected)
      .compilationRelations === 'determined';
}

export function mergeNativeAnalysis(
  target: DependencyAnalysisResult,
  source: DependencyAnalysisResult,
): void {
  if (source.unresolvedDependencies?.length)
    appendRecords(
      (target.unresolvedDependencies ??= []),
      source.unresolvedDependencies,
    );
  appendRecords(
    (target.declarationEvidence ??= []),
    source.declarationEvidence ?? [],
  );
  if (source.inactiveDeclarationRequests?.length)
    appendRecords(
      (target.inactiveDeclarationRequests ??= []),
      source.inactiveDeclarationRequests,
    );
  appendRecords(
    (target.declarationContexts ??= []),
    source.declarationContexts ?? [],
  );
  if (source.packageRequests?.length)
    appendRecords((target.packageRequests ??= []), source.packageRequests);
  appendRecords(target.facts, source.facts);
  appendRecords(target.diagnostics, source.diagnostics);
  target.complete &&= source.complete;
  if (source.nativeEvidence !== undefined)
    appendRecords((target.nativeEvidence ??= []), source.nativeEvidence);
}

/** Raw observation completeness remains available on each snapshot. A proved
 * stop or unknown obligation from a delegated request concerns its observing
 * Program only. Failures and unbound gaps retain their original meaning. */
export function effectiveNativeCollection(
  analysis: DependencyAnalysisResult,
  evidence: (() => NativeEvidenceSnapshot) | NativeAnalysisEvidence,
  collected: NativeCollectionStatus,
): NativeCollectionStatus {
  if (
    collected.compilationRelations === 'determined' ||
    collected.traversal !== 'complete-within-boundary' ||
    !analysis.inactiveDeclarationRequests?.length
  )
    return collected;
  const inactive = new Set(analysis.inactiveDeclarationRequests);
  const unknown = new Set(collected.undeterminedObligationIds);
  const withdrawn =
    typeof evidence === 'function'
      ? inactiveObligationIds(evidence(), inactive)
      : nativeQueries.inactiveObligations(evidence, inactive);
  for (const id of withdrawn) unknown.delete(id);
  const boundaries = collected.relationBoundaryIds.filter(
    (id) => !inactive.has(id),
  );
  return {
    ...collected,
    compilationRelations:
      unknown.size === 0 && boundaries.length === 0
        ? 'determined'
        : 'undetermined',
    undeterminedObligationIds: [...unknown],
    relationBoundaryIds: boundaries,
  };
}
