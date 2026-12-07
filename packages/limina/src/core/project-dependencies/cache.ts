import { clonePlainValue } from '#utils/values';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { currentEvidenceSpool } from '../analysis-cache/evidence-scope';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import { clearProducerLockedHandoffs } from '../build-graph/producer-handoff';
import type { SubscriptionPlan } from '../facts/subscription';
import { cloneTypeEvidence } from '../framework-semantic/prepared-dependency';
import type { ImportRecord } from '../import-analysis/records';
import type { TypeEvidence } from '../type-evidence/cache';
import type {
  ProjectDependencyCaches,
  ProjectDependencyCollection,
  ProjectDependencyObservation,
  ProjectDependencyPreparation,
  ProjectDependencyRequest,
  SourceEvidence,
} from './contracts';
import { cloneDependencyEvidence } from './evidence';
import { clearCoverageBoundedContexts } from './semantic-facts';

export {
  createProjectSemanticCacheIdentity,
  getProjectSemanticCacheIdentity,
  PROJECT_DEPENDENCY_ADAPTER_VERSION,
} from './identity';

export function isProjectedNativeRequest(
  request: ProjectDependencyRequest,
): boolean {
  return (
    currentEvidenceSpool() !== undefined &&
    request.context.semanticAuthority.family === 'typescript' &&
    (request.purpose === 'runtime-source' ||
      request.compilationObligationScope === 'generated-declaration-project-v1')
  );
}

export function createProjectDependencyCaches(
  analysisCache?: NativeAnalysisCache,
  metrics?: AnalysisMetricsRecorder,
  subscriptionPlan?: SubscriptionPlan,
): ProjectDependencyCaches {
  return {
    metrics,
    analysisCache,
    subscriptionPlan,
    referenceFacts: new Map(),
    physicalSourceSyntax: new Map(),
    projectDependencyCache: new Map(),
    projectDependencyPreparationCache: new Map(),
    sourceEvidenceCache: new Map(),
    typeScriptSemanticFactsCache: new Map(),
    nativeContextsByConfig: new Map(),
    runtimeSourceResolvers: new Map(),
    factCounters: {
      nativeResolutionReuses: 0,
      runtimeOnlyResolutions: 0,
    },
  };
}

/** Publication owns detached facts. Release rebuildable collection views before
 * encoding them; compiler evidence and execution input receipts stay retained. */
export function releaseProjectDependencyMemos(
  caches: ProjectDependencyCaches,
): void {
  caches.referenceFacts?.clear();
  caches.physicalSourceSyntax.clear();
  caches.projectDependencyCache.clear();
  caches.projectDependencyPreparationCache.clear();
  caches.sourceEvidenceCache.clear();
  caches.typeScriptSemanticFactsCache.clear();
  clearCoverageBoundedContexts(caches);
  caches.nativeContextsByConfig?.clear();
  caches.runtimeSourceResolvers?.clear();
  clearProducerLockedHandoffs(caches);
}

export function cloneProjectDependencyCollection(
  collection: ProjectDependencyCollection,
): ProjectDependencyCollection {
  return {
    declarationEvidence: collection.declarationEvidence,
    nativeEvidence: collection.nativeEvidence,
    declarationClosure:
      collection.declarationClosure === undefined
        ? undefined
        : clonePlainValue(collection.declarationClosure),
    referenceInputs:
      collection.referenceInputs === undefined
        ? undefined
        : clonePlainValue(collection.referenceInputs),
    dependencies: collection.dependencies.map((dependency) => ({
      ...dependency,
      evidence: cloneDependencyEvidence(dependency.evidence),
      nativeFact:
        dependency.nativeFact === undefined
          ? undefined
          : clonePlainValue(dependency.nativeFact),
      referenceRequirement:
        dependency.referenceRequirement === null
          ? null
          : { ...dependency.referenceRequirement },
      importRecord: clonePlainValue(dependency.importRecord),
      typeEvidence: cloneTypeEvidence(dependency.typeEvidence),
    })),
    failures: collection.failures.map((failure) => ({
      ...failure,
      decision:
        failure.decision === undefined ? undefined : { ...failure.decision },
      evidence: cloneDependencyEvidence(failure.evidence),
      importRecord:
        failure.importRecord === undefined
          ? undefined
          : clonePlainValue(failure.importRecord),
    })),
    observations: collection.observations.map(cloneObservation),
  };
}

export function cloneProjectDependencyPreparation(
  preparation: ProjectDependencyPreparation,
): ProjectDependencyPreparation {
  return {
    declarationClosure:
      preparation.declarationClosure === undefined
        ? undefined
        : clonePlainValue(preparation.declarationClosure),
    directSourceRecords: preparation.directSourceRecords.map((record) =>
      clonePlainValue(record),
    ),
    facts: preparation.facts.map((fact) => ({
      ...fact,
      compilationObligation:
        fact.compilationObligation === undefined
          ? undefined
          : clonePlainValue(fact.compilationObligation),
      importRecord: clonePlainValue(fact.importRecord),
      target: fact.target === null ? null : clonePlainValue(fact.target),
      typeEvidence: cloneTypeEvidence(fact.typeEvidence),
      typeEvidenceOrigin:
        fact.typeEvidenceOrigin === undefined
          ? undefined
          : { ...fact.typeEvidenceOrigin },
    })),
    failures: preparation.failures.map((failure) => ({
      ...failure,
      decision:
        failure.decision === undefined ? undefined : { ...failure.decision },
      evidence: cloneDependencyEvidence(failure.evidence),
      importRecord:
        failure.importRecord === undefined
          ? undefined
          : clonePlainValue(failure.importRecord),
    })),
    observations: preparation.observations.map(cloneObservation),
    ready: preparation.ready,
  };
}

function cloneObservation(
  observation: ProjectDependencyObservation,
): ProjectDependencyObservation {
  if (observation.kind === 'unmapped-generated')
    return {
      ...observation,
      evidence: cloneDependencyEvidence(observation.evidence),
    };
  return cloneMappedObservation(observation);
}

function cloneMissingObservation(
  observation: Extract<ProjectDependencyObservation, { kind: 'missing' }>,
  importRecord: ImportRecord,
): ProjectDependencyObservation {
  return {
    evidence: cloneDependencyEvidence(observation.evidence),
    importRecord,
    resolutionMode: observation.resolutionMode,
    kind: 'missing',
    typeEvidence:
      observation.typeEvidence === undefined ? undefined : { kind: 'missing' },
  };
}

function cloneResourceObservation(
  observation: Extract<ProjectDependencyObservation, { kind: 'resource' }>,
  importRecord: ImportRecord,
): ProjectDependencyObservation {
  return {
    evidence: cloneDependencyEvidence(observation.evidence),
    importRecord,
    resolutionMode: observation.resolutionMode,
    kind: 'resource',
    typeEvidence:
      observation.typeEvidence === undefined
        ? undefined
        : { ...observation.typeEvidence },
  };
}

function cloneSemanticOnlyObservation(
  observation: Extract<ProjectDependencyObservation, { kind: 'semantic-only' }>,
  importRecord: ImportRecord,
): ProjectDependencyObservation {
  return {
    evidence: cloneDependencyEvidence(observation.evidence),
    importRecord,
    resolutionMode: observation.resolutionMode,
    kind: 'semantic-only',
    typeEvidence: cloneTypeEvidence(observation.typeEvidence) as Extract<
      TypeEvidence,
      { kind: 'ambient' }
    >,
  };
}

function cloneMappedObservation(
  observation: Exclude<
    ProjectDependencyObservation,
    { kind: 'unmapped-generated' }
  >,
): ProjectDependencyObservation {
  const importRecord = clonePlainValue(observation.importRecord);
  if (observation.kind === 'missing')
    return cloneMissingObservation(observation, importRecord);
  return observation.kind === 'resource'
    ? cloneResourceObservation(observation, importRecord)
    : cloneSemanticOnlyObservation(observation, importRecord);
}

export function cloneSourceEvidence(evidence: SourceEvidence): SourceEvidence {
  return {
    diagnostics: [...evidence.diagnostics],
    filePath: evidence.filePath,
    records: evidence.records.map((record) => clonePlainValue(record)),
  };
}
