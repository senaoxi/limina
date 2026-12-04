import { workflowMode } from '#utils/workflow-mode';
import type { DeclarationContextDecision } from '../../domain/analysis/declaration-context';
import { nativeCollectionStatus } from '../../domain/analysis/native-collection';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { currentEvidenceSpool } from '../analysis-cache/evidence-scope';
import type {
  NativeContextArchiveBinding,
  ProjectDependencyCaches,
  ProjectDependencyRequest,
} from '../project-dependencies/contracts';
import { archiveNativeProjectContext } from '../project-dependencies/provider';
import type { ReferenceGraphFacts } from '../project-dependencies/reference-facts';
import {
  archiveReferenceIndexes,
  declarationDecisionInputs,
} from '../project-dependencies/reference-purpose-index';
import { projectDependencyFactsKey } from '../project-dependencies/semantic-facts';
import { isNodeModulesPath } from '../workspace/lookup/shared';
import {
  expandOwnership,
  lockedOwnershipFacts,
  type OwnershipFacts,
  partitionOwnership,
} from './checker-ownership-pages';
import type { CheckerDependencyFact } from './checker-ownership-types';
import {
  archiveNativeAnalysisEntry,
  type NativeAnalysisEvidence,
} from './native-analysis-evidence';
import type { GeneratedGraphPreparationState } from './prepare-state';

export function archiveLockedSource(
  request: ProjectDependencyRequest,
  collection: ReferenceGraphFacts,
  ownership: CheckerDependencyFact[],
  decisions: readonly DeclarationContextDecision[],
): OwnershipFacts | undefined {
  const { nativeEvidence: snapshot, ...projection } = collection;
  const memo = request.caches?.referenceFacts;
  if (
    !snapshot ||
    !memo ||
    workflowMode() !== 'active' ||
    request.context.semanticAuthority.family !== 'typescript'
  )
    return undefined;
  const key = projectDependencyFactsKey(request);
  if (memo.get(key)?.facts !== collection) return undefined;
  const { active, archived } = currentEvidenceSpool()
    ? partitionOwnership(ownership, snapshot)
    : { active: ownership, archived: [] };
  const aliases: unknown[] = [];
  for (const { nativeEvidence, supplementalAssessment } of active)
    aliases.push(nativeEvidence, supplementalAssessment);
  for (const { coverage, file, requestIds } of decisions)
    aliases.push(coverage, file, requestIds);
  const declarations = collection.declarationEvidence?.declarations ?? [];
  const eligible =
    decisions.length === 0 &&
    currentEvidenceSpool() &&
    collection.declarationEvidence?.authority.adapter ===
      'typescript-declarations-v1'
      ? declarations.filter((row) => !isNodeModulesPath(row.file.lexicalPath))
      : declarations;
  for (const { file, requestIds } of eligible) aliases.push(file, requestIds);
  const archive = archiveNativeProjectContext(request, snapshot, aliases);
  if (!archive) return undefined;
  const archivedEvidence = archiveNativeAnalysisEntry(
    snapshot,
    archive,
    nativeCollectionStatus(snapshot),
  );
  const facts = { ...projection, archivedEvidence };
  const page = archiveReferenceIndexes(
    collection,
    facts,
    archived,
    eligible.length < declarations.length ? Object.freeze(eligible) : undefined,
  );
  memo.set(key, page);
  const { readOwnership } = page;
  if (readOwnership)
    return {
      facts: active,
      readFacts: () =>
        expandOwnership(active, readOwnership(), archivedEvidence),
    };
  return undefined;
}

function graphSourceEntries(
  entries: readonly NativeAnalysisEvidence[],
): Map<NativeEvidenceSnapshot, number[]> {
  const result = new Map<NativeEvidenceSnapshot, number[]>();
  for (const [index, entry] of entries.entries()) {
    const property = Object.getOwnPropertyDescriptor(entry, 'snapshot');
    if (property === undefined || !('value' in property)) continue;
    const snapshot = property.value as NativeEvidenceSnapshot;
    const positions = result.get(snapshot) ?? [];
    positions.push(index);
    result.set(snapshot, positions);
  }
  return result;
}

function exposedSourceAliases(
  state: GeneratedGraphPreparationState,
  caches: ProjectDependencyCaches,
): Map<string, object[]> {
  const byConfig = new Map<string, object[]>();
  const add = (
    config: string,
    ...values: readonly (object | null | undefined)[]
  ) => {
    const aliases = byConfig.get(config) ?? [];
    for (const value of values)
      if (value !== undefined && value !== null && Object.isFrozen(value))
        aliases.push(value);
    if (aliases.length > 0) byConfig.set(config, aliases);
  };
  for (const { consumerConfigPath, nativeEvidence } of lockedOwnershipFacts(
    state.checkerOwnershipPlan,
  ))
    if (nativeEvidence !== undefined)
      add(
        consumerConfigPath,
        nativeEvidence,
        nativeEvidence.origin,
        nativeEvidence.coverage,
        nativeEvidence.obligation,
      );
  const decisionGroups = [
    state.checkerOwnershipPlan.declarationContexts,
    state.dependencyAnalysis.declarationContexts,
    caches.coreCollectionRun?.declarationContexts,
  ];
  for (const decisions of decisionGroups) {
    if (decisions === undefined) continue;
    for (const decision of decisions)
      add(
        decision.consumerConfig,
        decision.file,
        decision.coverage,
        decision.requestIds,
      );
  }
  const declarations = state.dependencyAnalysis.declarationEvidence ?? [];
  for (const evidence of declarations)
    for (const declaration of declarationDecisionInputs(evidence))
      add(evidence.sourceConfig, declaration.file, declaration.requestIds);
  const assessments = caches.supplementalAssessments ?? [];
  for (const assessment of assessments)
    add(assessment.context.inputs.config, assessment);
  return byConfig;
}

/** The graph still belongs to preparation. Transfer every exact root owner to
 * the sealed page's handle while preserving published ownership leaves. */
export function archiveSourceAnalysis(
  state: GeneratedGraphPreparationState,
  caches: ProjectDependencyCaches,
  sources: ReadonlyMap<NativeEvidenceSnapshot, NativeContextArchiveBinding>,
): number {
  const { analysisCache, nativeObservations } = caches;
  const entries = state.dependencyAnalysis.nativeEvidence;
  if (
    entries === undefined ||
    analysisCache === undefined ||
    nativeObservations === undefined ||
    sources.size === 0
  )
    return 0;
  const positions = graphSourceEntries(entries);
  const aliases = exposedSourceAliases(state, caches);
  let archiveCount = 0;
  for (const [snapshot, binding] of sources) {
    const context = snapshot.contexts[0];
    const slots = positions.get(snapshot);
    if (
      context === undefined ||
      slots === undefined ||
      context.inputs.config !== context.inputs.sourceConfig ||
      binding.compilationObligationScope !== 'generated-declaration-project-v1'
    )
      continue;
    const archive = nativeObservations.archive(snapshot, () =>
      analysisCache.archiveNativeSnapshot(
        binding,
        snapshot,
        aliases.get(context.inputs.config),
      ),
    );
    if (archive === undefined) continue;
    for (const slot of slots)
      entries[slot] = archiveNativeAnalysisEntry(
        snapshot,
        archive,
        entries[slot]!.collection,
      );
    archiveCount += 1;
  }
  return archiveCount;
}
