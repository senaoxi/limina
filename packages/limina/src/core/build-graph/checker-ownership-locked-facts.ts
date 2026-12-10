import type { ResolvedLiminaInputs } from '#config/runner';
import { isInsideNodeModules, toRelativePath } from '#utils/path';
import { shadowComparison } from '#utils/workflow-mode';
import { isDeepStrictEqual } from 'node:util';
import type { DeclarationContextDecision } from '../../domain/analysis/declaration-context';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { recordCacheHit } from '../analysis-cache/profile-decisions';
import {
  appendVueExecutionInputs,
  peekVueExecutionInputs,
} from '../analysis-cache/vue-execution-inputs';
import type { ImportAnalysisContext } from '../import-analysis/runner';
import { shouldInferDeclarationReferenceFromImportRecord } from '../import-graph/declaration-reference-evidence';
import { getProjectSemanticCacheIdentity } from '../project-dependencies/identity';
import { retainNativeObservation } from '../project-dependencies/native-evidence-retention';
import { withDeclarationLoading } from '../project-dependencies/provider';
import {
  readReferenceGraphFacts,
  type ReferenceDependency,
  type ReferenceGraphFacts,
} from '../project-dependencies/reference-facts';
import {
  activeReferencePurposeIndexes,
  compareIndexedOccurrences,
  observeReferencePurposeParity,
} from '../project-dependencies/reference-purpose-index';
import {
  createAutoProjectSemanticContext,
  type createProjectDependencyCaches,
  type ProjectDependencyFailure,
} from '../project-dependencies/runner';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import { retainDependencyFailure } from './analysis-failure';
import { archiveLockedSource } from './archive-source-analysis';
import type { AutoScopeProject } from './auto-checker-types';
import type { CheckerOwnershipDiscovery } from './checker-ownership-discovery';
import type {
  CheckerDependencyFact,
  PromotionInput,
  TypeConfigOwnershipState,
} from './checker-ownership-types';
import { coreCollectionRun } from './core-collection-run';
import { collectDeclarationContextDecisions } from './declaration-context-decisions';
import { sourceProjectToolchain } from './framework-source-authority';
import { assessMissingNativeImports } from './locked-supplemental-assessment';
import {
  computeLockedHandoffKey,
  freezeHandoffCollection,
  type ProducerLockedProjectHandoff,
  recordProducerLockedHandoff,
} from './producer-handoff';
import { recordSourceWork } from './source-completeness-seal';

function formatProjectDependencyFailure(options: {
  config: ResolvedLiminaInputs;
  failure: ProjectDependencyFailure;
}): string {
  return [
    'Checker semantic dependency collection failed:',
    `  config: ${toRelativePath(options.config.rootDir, options.failure.configPath)}`,
    `  framework: ${options.failure.framework}`,
    `  stage: ${options.failure.stage}`,
    ...(options.failure.importRecord === undefined
      ? []
      : [
          `  file: ${toRelativePath(options.config.rootDir, options.failure.importRecord.filePath)}:${options.failure.importRecord.line}`,
          `  imported specifier: ${options.failure.importRecord.specifier}`,
        ]),
    `  reason: ${options.failure.reason}`,
  ].join('\n');
}

function createLockedDependencyFact(
  project: AutoScopeProject,
  dependency: ReferenceDependency,
): CheckerDependencyFact {
  const nativeEvidence = dependency.nativeFact?.nativeEvidence;
  if (dependency.referenceRequirement !== null) {
    return {
      nativeEvidence,
      consumerConfigPath: project.configPath,
      importRecord: dependency.importRecord,
      physicalTargetPath: dependency.referenceRequirement.targetFileName,
      physicalTargetProvenance: 'checker-source',
      typeEvidenceKind: getSupportedEvidenceKind(dependency),
      referenceRequirement: dependency.referenceRequirement,
    };
  }
  return {
    nativeEvidence,
    consumerConfigPath: project.configPath,
    importRecord: dependency.importRecord,
    physicalTargetPath: null,
    physicalTargetProvenance: null,
    typeEvidenceKind: getSupportedEvidenceKind(dependency),
    referenceRequirement: dependency.referenceRequirement,
  };
}

export function collectLockedProjectFacts(options: {
  discovery: CheckerOwnershipDiscovery;
  caches: ReturnType<typeof createProjectDependencyCaches>;
  config: ResolvedLiminaInputs;
  importAnalysis: ImportAnalysisContext;
  project: AutoScopeProject;
  state: TypeConfigOwnershipState & {
    semanticAuthority: Extract<
      TypeConfigOwnershipState['semanticAuthority'],
      { kind: 'locked' }
    >;
  };
  verifiedHandoff?: ProducerLockedProjectHandoff;
  workspaceSourceBoundary: WorkspaceSourceBoundary;
}): {
  facts: CheckerDependencyFact[];
  readFacts?: () => CheckerDependencyFact[];
  problems: string[];
  failures: string[];
  declarationContexts: DeclarationContextDecision[];
  promotionInputs?: PromotionInput[];
} {
  const facts: CheckerDependencyFact[] = [];
  const context = createAutoProjectSemanticContext({
    authority: options.state.semanticAuthority,
    project: options.project,
    workspaceSourceBoundary: options.workspaceSourceBoundary,
  });
  const request = {
    compilationObligationScope: 'generated-declaration-project-v1' as const,
    caches: options.caches,
    context,
    importAnalysis: options.importAnalysis,
    runtimeFileNames:
      context.semanticAuthority.family === 'vue' ||
      context.semanticAuthority.family === 'astro'
        ? context.fileNames.filter((file) => !isInsideNodeModules(file))
        : undefined,
  };
  const frameworkToolchain = sourceProjectToolchain(options.project);
  let collection: ReferenceGraphFacts;
  if (options.verifiedHandoff !== undefined) {
    options.verifiedHandoff.reads.publish();
    options.verifiedHandoff.vueExecutionInputs?.publish();
    if (
      context.vueSemanticIdentity !== undefined &&
      options.verifiedHandoff.vueIdentity !== undefined
    ) {
      appendVueExecutionInputs(
        options.verifiedHandoff.vueIdentity,
        context.vueSemanticIdentity,
      );
      recordCacheHit(
        'vue-context',
        'invocation-memory',
        context.configPath,
        options.verifiedHandoff.adoptionDecision,
      );
    }
    collection = options.verifiedHandoff.collection;
    retainNativeObservation(options.caches, collection.nativeEvidence);
    const memoRequest = withDeclarationLoading(request);
    const memoKey = JSON.stringify([
      getProjectSemanticCacheIdentity(memoRequest),
      memoRequest.compilationObligationScope,
    ]);
    options.caches.referenceFacts?.set(memoKey, {
      facts: collection,
      vueIdentity: memoRequest.context.vueSemanticIdentity,
    });
  } else if (
    context.semanticAuthority.family !== 'typescript' &&
    !context.virtualFiles?.size
  ) {
    const reads = new EpochInputs();
    collection = reads.collect(() => readReferenceGraphFacts(request));
    if (collection.failures.length === 0) {
      const vueInputs =
        context.semanticAuthority.family === 'vue'
          ? peekVueExecutionInputs(context.vueSemanticIdentity)
          : undefined;
      if (
        vueInputs !== undefined ||
        context.semanticAuthority.family !== 'vue'
      ) {
        reads.compact();
        recordProducerLockedHandoff(options.caches, context.configPath, {
          key: computeLockedHandoffKey({
            context,
            project: options.project,
            coverageVersion: options.caches.sourceConfigCoverage?.inputVersion,
            frameworkToolchain,
          }),
          collection: freezeHandoffCollection(collection),
          reads,
          vueIdentity: context.vueSemanticIdentity,
          vueExecutionInputs: vueInputs,
          adoptionDecision: options.caches.analysisCache?.vue.adoptionDecision(
            context.configPath,
          ),
        });
      }
    }
  } else {
    collection = readReferenceGraphFacts(request);
  }
  recordSourceWork(options.caches, context, collection, frameworkToolchain);
  const nativeFailures = collection.nativeEvidence?.failures ?? [];
  const run = coreCollectionRun(options.caches);
  for (const failure of nativeFailures) run.failureIds.add(failure.id);
  const declaration = collectDeclarationContextDecisions({
    policy: options.caches.declarationContextPolicy,
    project: options.project,
    evidence: collection.declarationEvidence,
    unsupportedDependencies: collection.dependencies,
    allowUnqualifiedLocal: !['typescript', 'vue'].includes(
      options.state.semanticAuthority.family,
    ),
    coverageIndex: options.caches.sourceConfigCoverage,
    isWorkspaceFile:
      options.workspaceSourceBoundary.governance?.isWorkspaceFile,
  });
  const indexes = activeReferencePurposeIndexes(collection);
  const failures = collection.failures
    .filter(
      (failure) =>
        !failure.importRecord ||
        declaration.isActiveSource(failure.importRecord.filePath),
    )
    .map((failure) => {
      const detail = formatProjectDependencyFailure({
        config: options.config,
        failure,
      });
      retainDependencyFailure(options.caches, failure, detail);
      return detail;
    });
  const isEligible = (dependency: ReferenceDependency) =>
    declaration.isActiveSource(dependency.importRecord.filePath) &&
    shouldInferDeclarationReferenceFromImportRecord(dependency.importRecord);
  const ownershipInputs = indexes
    ? indexes.buildColoring.map((row) => row.value)
    : collection.ownershipInputs;
  const accepted = indexes
    ? new Map<ReferenceDependency, CheckerDependencyFact>()
    : undefined;
  for (const dependency of ownershipInputs) {
    if (!isEligible(dependency)) continue;
    const fact = createLockedDependencyFact(options.project, dependency);
    facts.push(fact);
    accepted?.set(dependency, fact);
  }
  const isActiveNativeRequest = ({
    record,
  }: ReferenceGraphFacts['unresolvedNativeRecords'][number]) =>
    declaration.isActiveSource(record.filePath);
  const snapshot =
    options.state.semanticAuthority.source === 'baseline'
      ? collection.nativeEvidence
      : undefined;
  const unresolvedNativeRecords = snapshot
    ? (
        indexes?.audit.unresolved.map((row) => row.value) ??
        collection.unresolvedNativeRecords
      ).filter(isActiveNativeRequest)
    : undefined;
  observeReferencePurposeParity(collection, (indexes) => {
    const projectFacts = (rows: typeof indexes.buildColoring) =>
      rows
        .map(({ value }) => value)
        .filter(isEligible)
        .map((dependency) =>
          createLockedDependencyFact(options.project, dependency),
        );
    shadowComparison(
      'ownership-build-coloring',
      isDeepStrictEqual(facts, projectFacts(indexes.buildColoring)),
    );
    shadowComparison(
      'ownership-promotion',
      isDeepStrictEqual(
        facts.filter((fact) => fact.referenceRequirement !== null),
        projectFacts(indexes.promotion),
      ),
    );
    if (unresolvedNativeRecords)
      compareIndexedOccurrences(
        'ownership-unresolved-requests',
        unresolvedNativeRecords,
        indexes.audit.unresolved,
        isActiveNativeRequest,
      );
  });
  const supplementalProblems =
    snapshot && unresolvedNativeRecords
      ? assessMissingNativeImports({
          ...options,
          facts,
          records: unresolvedNativeRecords,
          snapshot,
        })
      : [];
  options.caches.analysisCache?.finishProjectRecords(context.configPath);
  const ownership = archiveLockedSource(
    request,
    collection,
    facts,
    declaration.decisions,
  );
  return {
    ...(ownership ?? { facts }),
    promotionInputs:
      indexes && accepted && promotionInputs(indexes, accepted, facts),
    problems: [...declaration.problems, ...supplementalProblems],
    failures: [...nativeFailures.map((failure) => failure.detail), ...failures],
    declarationContexts: declaration.decisions,
  };
}

function promotionInputs(
  indexes: NonNullable<ReturnType<typeof activeReferencePurposeIndexes>>,
  accepted: ReadonlyMap<ReferenceDependency, CheckerDependencyFact>,
  facts: readonly CheckerDependencyFact[],
): PromotionInput[] {
  const candidates = indexes.promotion.flatMap(({ key, value }) => {
    const fact = accepted.get(value);
    return fact === undefined ? [] : [{ key, fact }];
  });
  const supplementalByRecord = new Map(
    facts.flatMap((fact) =>
      fact.supplementalAssessment === undefined
        ? []
        : [[fact.importRecord, fact] as const],
    ),
  );
  for (const { key, value } of indexes.audit.unresolved) {
    const fact = supplementalByRecord.get(value.record);
    const assessment = fact?.supplementalAssessment;
    if (fact === undefined || assessment === undefined) continue;
    candidates.push({
      key: {
        ...key,
        contextId: assessment.baselineContextId,
        requestId: assessment.requestId,
        provenance: assessment.source,
      },
      fact,
    });
  }
  return candidates;
}

function getSupportedEvidenceKind(
  dependency: ReferenceDependency,
): CheckerDependencyFact['typeEvidenceKind'] {
  const evidence = dependency.typeEvidence;
  if (evidence === undefined) return 'unobserved';
  if (evidence.kind === 'unsupported-checker')
    throw new Error(
      'Unsupported evidence cannot become a locked dependency fact.',
    );
  return evidence.kind;
}
