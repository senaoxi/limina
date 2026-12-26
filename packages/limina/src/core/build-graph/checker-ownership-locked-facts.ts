import type { ResolvedLiminaInputs } from '#config/runner';
import { isInsideNodeModules, toRelativePath } from '#utils/path';
import { shadowComparison } from '#utils/workflow-mode';
import { isDeepStrictEqual } from 'node:util';
import { currentProfile } from '../../application/analysis/observability';
import type { DeclarationContextDecision } from '../../domain/analysis/declaration-context';
import { activeProjectBatch } from '../analysis-cache/batch-observation';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { recordCacheHit } from '../analysis-cache/profile-decisions';
import { canProject } from '../analysis-cache/resident-projection';
import {
  appendVueExecutionInputs,
  peekVueExecutionInputs,
} from '../analysis-cache/vue-execution-inputs';
import type { ImportAnalysisContext } from '../import-analysis/runner';
import { shouldInferDeclarationReferenceFromImportRecord } from '../import-graph/declaration-reference-evidence';
import type { ProjectDependencyRequest } from '../project-dependencies/contracts';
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
import {
  currentLockedProject,
  type LockedProjection,
  type ResidentLockedProject,
  residentLockedProject,
  type ResumedProject,
} from './resident-locked-project';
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

export interface LockedProjectOptions {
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
}

interface PreparedProject {
  options: LockedProjectOptions;
  request: ProjectDependencyRequest;
  frameworkToolchain?: string;
  resident?: ResidentLockedProject;
  handoffKey?: string;
}
function scopeRequest(
  options: LockedProjectOptions,
  context: ProjectDependencyRequest['context'],
): ProjectDependencyRequest {
  const scoped = withDeclarationLoading({
    compilationObligationScope: 'generated-declaration-project-v1' as const,
    caches: options.caches,
    context,
    importAnalysis: options.importAnalysis,
    runtimeFileNames:
      context.semanticAuthority.family === 'vue' ||
      context.semanticAuthority.family === 'astro'
        ? context.fileNames.filter((file) => !isInsideNodeModules(file))
        : undefined,
  });
  const request = canProject(options.caches.analysisCache)
    ? {
        ...scoped,
        projectSemanticCacheIdentity: getProjectSemanticCacheIdentity(scoped),
      }
    : scoped;
  return request;
}

export function selectLockedProject(
  options: LockedProjectOptions,
  handoff?: {
    entry: ProducerLockedProjectHandoff;
    context: ProjectDependencyRequest['context'];
  },
): (() => LockedFacts) | undefined {
  const bound = handoff
    ? {
        request: scopeRequest(options, handoff.context),
        accepted: handoff.entry,
        handoffKey: handoff.entry.key,
      }
    : currentLockedProject(options);
  if (!bound) return undefined;
  const { request, accepted, handoffKey } = bound;
  return () =>
    resumeLockedProjectFacts(
      {
        options,
        request,
        resident: 'resident' in accepted ? accepted.resident : undefined,
        frameworkToolchain: sourceProjectToolchain(options.project),
        handoffKey,
      },
      accepted,
    );
}

export function prepareLockedProject(
  options: LockedProjectOptions,
): PreparedProject {
  const observer = currentProfile();
  observer?.metric(
    'graph.locked-projects.prepared',
    ['project', observer.project(options.project.configPath)],
    'calls',
    1,
  );
  const context = createAutoProjectSemanticContext({
    authority: options.state.semanticAuthority,
    project: options.project,
    workspaceSourceBoundary: options.workspaceSourceBoundary,
  });
  const request = scopeRequest(options, context);
  const frameworkToolchain = sourceProjectToolchain(options.project);
  const handoffKey =
    context.semanticAuthority.family === 'typescript' ||
    context.virtualFiles?.size
      ? undefined
      : computeLockedHandoffKey({
          context,
          project: options.project,
          coverageVersion: options.caches.sourceConfigCoverage?.inputVersion,
          frameworkToolchain,
        });
  const resident = canProject(options.caches.analysisCache)
    ? residentLockedProject(options, request, handoffKey)
    : undefined;
  return {
    options,
    request: resident
      ? { ...request, residentOwner: 'locked-project' }
      : request,
    frameworkToolchain,
    resident,
    handoffKey,
  };
}

interface LockedFacts {
  facts: CheckerDependencyFact[];
  readFacts?: () => CheckerDependencyFact[];
  problems: string[];
  failures: string[];
  declarationContexts: DeclarationContextDecision[];
  promotionInputs?: PromotionInput[];
}

function rememberHandoff(
  prepared: PreparedProject,
  collection: ReferenceGraphFacts,
  reads: EpochInputs,
): void {
  const { request, options } = prepared;
  const { context } = request;
  if (prepared.handoffKey === undefined || collection.failures.length > 0)
    return;
  const isVue = context.semanticAuthority.family === 'vue';
  const vueInputs = isVue
    ? peekVueExecutionInputs(context.vueSemanticIdentity)
    : undefined;
  if (isVue && !vueInputs) return;
  reads.compact();
  recordProducerLockedHandoff(options.caches, context.configPath, {
    key: prepared.handoffKey,
    collection: freezeHandoffCollection(collection),
    reads,
    vueIdentity: context.vueSemanticIdentity,
    vueExecutionInputs: vueInputs,
    adoptionDecision: options.caches.analysisCache?.vue.adoptionDecision(
      context.configPath,
    ),
  });
}

export function collectLockedProjectFacts(
  prepared: PreparedProject,
): LockedFacts {
  const { request, options, resident } = prepared;
  const { context } = request;
  const isAdapter =
    context.semanticAuthority.family !== 'typescript' &&
    !context.virtualFiles?.size;
  const reads = isAdapter
    ? new EpochInputs()
    : resident && new EpochInputs(options.caches.analysisCache?.inputs);
  const collection = reads
    ? reads.collect(() => readReferenceGraphFacts(request))
    : readReferenceGraphFacts(request);
  if (isAdapter && reads) rememberHandoff(prepared, collection, reads);
  return completeLockedProject(prepared, collection, reads);
}

function resumeLockedProjectFacts(
  prepared: PreparedProject,
  accepted: ResumedProject | ProducerLockedProjectHandoff,
): LockedFacts {
  const { request, options } = prepared;
  const { context } = request;
  const { collection, reads } = accepted;
  reads.publish();
  const handoff = options.verifiedHandoff;
  if (handoff) {
    handoff.vueExecutionInputs?.publish();
    const vueSource = handoff.vueIdentity ?? handoff.vueExecutionInputs;
    if (vueSource && context.vueSemanticIdentity) {
      appendVueExecutionInputs(vueSource, context.vueSemanticIdentity);
      recordCacheHit(
        'vue-context',
        'invocation-memory',
        context.configPath,
        handoff.adoptionDecision,
      );
    }
  } else rememberHandoff(prepared, collection, reads);
  if (context.semanticAuthority.family !== 'typescript') {
    retainNativeObservation(options.caches, collection.nativeEvidence);
    const memoKey = JSON.stringify([
      getProjectSemanticCacheIdentity(request),
      request.compilationObligationScope,
    ]);
    options.caches.referenceFacts?.set(memoKey, {
      facts: collection,
      vueIdentity: context.vueSemanticIdentity,
    });
  }
  return completeLockedProject(
    prepared,
    collection,
    prepared.resident ? reads : undefined,
    'projection' in accepted ? accepted.projection : undefined,
  );
}

// Both paths issue current source and declaration decisions. A prior work
// record, live supplemental assessment or archive cannot qualify this run.
function completeLockedProject(
  prepared: PreparedProject,
  collection: ReferenceGraphFacts,
  capture?: EpochInputs,
  projection?: LockedProjection,
): LockedFacts {
  const { options, request, frameworkToolchain, resident } = prepared;
  const { context } = request;
  if (context.semanticAuthority.family !== 'typescript')
    activeProjectBatch()?.frameworkInputs(
      context.sourceConfigPath ?? context.configPath,
      capture,
      collection.dependencies,
    );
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
  const projected =
    declaration.decisions.length === 0 && declaration.problems.length === 0
      ? projection
      : undefined;
  if (projected) {
    options.caches.analysisCache?.finishProjectRecords(context.configPath);
    return {
      ...(archiveLockedSource(request, collection, projected.facts, []) ?? {
        facts: projected.facts,
      }),
      promotionInputs: projected.promotionInputs,
      declarationContexts: [],
      failures: [],
      problems: [],
    };
  }
  const facts: CheckerDependencyFact[] = [];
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
  const promotion =
    indexes && accepted && promotionInputs(indexes, accepted, facts);
  if (
    resident &&
    capture &&
    declaration.problems.length === 0 &&
    supplementalProblems.length === 0
  ) {
    const projection: LockedProjection | undefined =
      promotion &&
      declaration.decisions.length === 0 &&
      !unresolvedNativeRecords?.length
        ? { facts, promotionInputs: promotion }
        : undefined;
    resident.capture(collection, capture, projection);
  }
  const ownership = archiveLockedSource(
    request,
    collection,
    facts,
    declaration.decisions,
  );
  return {
    ...(ownership ?? { facts }),
    promotionInputs: promotion,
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
