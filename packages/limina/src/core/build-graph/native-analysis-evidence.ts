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
  nativeSummary,
  packUnpublishedOutputEvidence,
  residentNativeAnalysisEntry,
} from './native-analysis-payload';
import { inactiveObligationIds } from './native-evidence-queries';
import type { DependencyAnalysisResult } from './types';

export type NativeAnalysisEvidence =
  | LegacyNativeAnalysisEvidence
  | {
      readonly contexts: NativeEvidenceSnapshot['contexts'];
      readonly collection: NativeCollectionStatus;
    };

export interface LegacyNativeAnalysisEvidence {
  readonly snapshot: NativeEvidenceSnapshot;
  readonly collection: NativeCollectionStatus;
  readonly referenceProjection: NativeReferenceProjection;
}

const archivedEntries = new WeakMap<
  ArchivedNativeSnapshot,
  NativeAnalysisEvidence
>();

// Published units are cloned. Reuse coverage only for the same checker and
// source config in the analysis that observed the package resolutions.
const coveredTypeScriptInputs = new WeakMap<
  DependencyAnalysisResult,
  Map<string, string>
>();

export function recordCoveredTypeScriptInputs(
  analysis: DependencyAnalysisResult,
  configPath: string,
  checkerName: string,
): void {
  let projects = coveredTypeScriptInputs.get(analysis);
  if (!projects) {
    projects = new Map();
    coveredTypeScriptInputs.set(analysis, projects);
  }
  projects.set(configPath, checkerName);
}

export function hasCoveredTypeScriptInputs(
  analysis: DependencyAnalysisResult | undefined,
  configPath: string,
  checkerName: string,
): boolean {
  return (
    analysis !== undefined &&
    coveredTypeScriptInputs.get(analysis)?.get(configPath) === checkerName
  );
}

export function archiveNativeAnalysisEntry(
  snapshot: NativeEvidenceSnapshot,
  archive: ArchivedNativeSnapshot,
  collection?: NativeCollectionStatus,
): NativeAnalysisEvidence {
  const retained = archivedEntries.get(archive);
  if (retained !== undefined) return retained;
  const entry = archivedNativeAnalysisEntry(
    archive,
    collection ?? nativeCollectionStatus(snapshot),
    snapshot,
  );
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
  retainNativeEntry(analysis, issuedArchiveEntry(archive));
}

export function issuedArchiveEntry(
  archive: ArchivedNativeSnapshot,
): NativeAnalysisEvidence {
  const entry = archivedEntries.get(archive);
  if (entry === undefined)
    throw new Error('Unbound archived compiler observation.');
  return entry;
}

/**
Legacy analysis returns raw proof roots whose identity must survive later reads.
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
  const entry =
    packed ??
    (workflowMode() === 'active'
      ? residentNativeAnalysisEntry(snapshot, collected)
      : {
          snapshot,
          collection: collected,
          referenceProjection: projectNativeReferences(snapshot),
        });
  if (packed === undefined) bindEvidenceEntry(entry, snapshot);
  analysis.nativeEvidence.push(entry);
  analysis.complete &&=
    effectiveNativeCollection(analysis, () => snapshot, collected)
      .compilationRelations === 'determined';
}

export function mergeNativeAnalysis(
  target: DependencyAnalysisResult,
  source: DependencyAnalysisResult,
): void {
  const coveredProjects = coveredTypeScriptInputs.get(source) ?? [];
  for (const [configPath, checker] of coveredProjects)
    recordCoveredTypeScriptInputs(target, configPath, checker);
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
      : nativeSummary.inactiveObligations(evidence, inactive);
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
