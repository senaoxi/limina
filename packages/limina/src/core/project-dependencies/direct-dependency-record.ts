import { normalizeAbsolutePath } from '#utils/path';
import type { VueGraphOccurrence } from '../analysis-cache/vue-graph-facts';
import type { DeclarationReferenceRequirement } from '../dependency-semantics';
import { lockedCheckerEvidence } from '../import-analysis/checker-resolution-provider';
import type { CanonicalImportResolutionEvidence } from '../import-analysis/runner';
import { classifyImportRuntimeEvidence } from '../import-analysis/runtime-evidence';
import { getResolvedTargetKind } from '../import-graph/declaration-classifier';
import type { TypeEvidence } from '../type-evidence/cache';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import {
  nativeObservationFailureKind,
  observationErrorDetail,
} from '../typescript-semantic/native-observation-failure';
import type {
  DirectSourceDependency,
  ProjectDependencyCollection,
  ProjectDependencyRequest,
} from './contracts';
import {
  isRecordAmbientObservation,
  isRecordPendingRequirement,
  observeDirectRequirement,
} from './direct-observation';
import { createDirectDependencyEvidence } from './evidence';
import { createProjectDependencyFailure } from './failure';
import { getDirectNativeFact, getNativeTargetPath } from './native-dependency';
import {
  getDirectResolutionMode,
  getExplicitResolutionMode,
} from './resolution-mode';
import { isNativeProjectDependencyTarget } from './source-evidence';

export interface CollectRecordOptions {
  collection: ProjectDependencyCollection;
  importRecord: DirectSourceDependency['importRecord'];
  request: ProjectDependencyRequest;
}

export interface DirectRecordResolution extends CollectRecordOptions {
  evidence: CanonicalImportResolutionEvidence;
  nativeFact: NativeDependencyFact | undefined;
}

type SemanticResolutionTarget = NonNullable<
  CanonicalImportResolutionEvidence['semanticEvidence']
>['target'];

function createDirectDependency(
  options: DirectRecordResolution & {
    resolutionMode: string;
    resolvedFilePath: string;
    typeEvidence?: TypeEvidence;
    referenceRequirement: DeclarationReferenceRequirement | null;
  },
): DirectSourceDependency {
  const resolvedFilePath = normalizeAbsolutePath(options.resolvedFilePath);
  return {
    evidence: createDirectDependencyEvidence(options),
    nativeFact:
      options.request.purpose === 'runtime-source'
        ? undefined
        : options.nativeFact,
    referenceRequirement: options.referenceRequirement,
    importRecord: options.importRecord,
    provenance: 'direct-source',
    resolutionMode: options.resolutionMode,
    resolvedFilePath,
    targetKind: getResolvedTargetKind(resolvedFilePath),
    typeEvidence: options.typeEvidence,
  };
}

function getDirectResolvedFilePath(
  options: DirectRecordResolution,
): string | undefined {
  const { evidence, nativeFact } = options;
  if (nativeFact === undefined) return getDirectCheckerTargetPath(evidence);
  const nativeTarget = getNativeTargetPath(nativeFact);
  if (nativeTarget !== undefined) return nativeTarget;
  return options.request.purpose === 'runtime-source'
    ? getDirectCheckerTargetPath(evidence)
    : undefined;
}

function getDirectCheckerTargetPath(
  evidence: CanonicalImportResolutionEvidence,
): string | undefined {
  const target =
    evidence.semanticEvidence === undefined
      ? evidence.typeScriptResolution
      : evidence.semanticEvidence.target;
  return target?.resolvedFileName;
}

function nativeRuntimeEvidence(
  options: CollectRecordOptions,
  target: CanonicalImportResolutionEvidence['typeScriptResolution'],
): CanonicalImportResolutionEvidence {
  return {
    eligibility: {
      kind: 'not-applicable',
      reason: 'Runtime resolution does not establish compilation obligations.',
    },
    oxcResolvedFilePath: null,
    typeScriptResolution: target,
    runtimeEvidence: classifyImportRuntimeEvidence({
      specifier: options.importRecord.specifier,
      containingFile: options.importRecord.filePath,
      compilerOptions: options.request.context.compilerOptions,
      extensions: [...options.request.context.extensions],
      oxcResolvedFilePath: null,
      typeScriptResolution: target,
    }),
  };
}

function resolveDirectCheckerEvidence(
  options: CollectRecordOptions,
  readNativeFact: () => NativeDependencyFact | undefined,
) {
  const resolver = options.request.runtimeSourceResolver;
  if (resolver !== undefined) {
    const matchedNative = readNativeFact();
    if (matchedNative !== undefined) {
      if (options.request.caches?.factCounters !== undefined) {
        options.request.caches.factCounters.nativeResolutionReuses += 1;
      }
      return nativeRuntimeEvidence(options, matchedNative.resolution.target);
    }
    const runtime = resolver.resolve(
      options.importRecord,
      getExplicitResolutionMode(options),
    );
    if (
      runtime !== undefined &&
      options.request.caches?.factCounters !== undefined
    )
      options.request.caches.factCounters.runtimeOnlyResolutions += 1;
    return nativeRuntimeEvidence(options, runtime?.target ?? null);
  }
  return resolveSemanticCheckerEvidence(options);
}

function resolveSemanticCheckerEvidence(options: CollectRecordOptions) {
  const context = {
    astroSemanticProject: options.request.context.astroSemanticProject,
    checkerPresets: [],
    configPath: options.request.context.configPath,
    extensions: [...options.request.context.extensions],
    resolverConfigPath: options.request.context.resolverConfigPath,
    semanticFamily: options.request.context.semanticAuthority.family,
    svelteSemanticProject: options.request.context.svelteSemanticProject,
    typeScriptSemanticContext:
      options.request.purpose === 'runtime-source'
        ? undefined
        : options.request.typeScriptSemanticContext,
    vueSemanticIdentity: options.request.context.vueSemanticIdentity,
  };
  const runtime =
    options.request.purpose === 'runtime-source'
      ? options.request.importAnalysis.resolveCheckerRuntimeImportEvidence?.({
          compilerOptions: options.request.context.compilerOptions,
          context,
          importRecord: options.importRecord,
        })
      : undefined;
  return (
    runtime ??
    options.request.importAnalysis.resolveCheckerImportEvidence(
      options.importRecord,
      options.importRecord.filePath,
      options.request.context.compilerOptions,
      context,
    )
  );
}

function isCollectDirectFailure(options: DirectRecordResolution): boolean {
  const failure = options.evidence.semanticFailure;
  if (failure === undefined) return false;
  const evidence = createDirectDependencyEvidence({
    ...options,
    resolutionMode: getDirectResolutionMode(options),
  });
  options.collection.failures.push(
    createProjectDependencyFailure({
      evidence,
      identity: JSON.stringify(failure),
      importRecord: options.importRecord,
      reason: failure.reason,
      request: options.request,
      stage: 'module-resolution',
    }),
  );
  return true;
}

function addDirectObservation(
  options: DirectRecordResolution & { resolvedFilePath: string | undefined },
): void {
  const hasResourceEvidence = [
    options.evidence.runtimeEvidence.classification === 'resource',
    options.resolvedFilePath !== undefined,
    // A raw framework lookup can explain runtime presence, never a source edge.
    options.evidence.typeScriptResolution?.resolvedBy === 'checker-source',
  ].some(Boolean);
  const resolutionMode = getDirectResolutionMode(options);
  options.collection.observations.push({
    evidence: createDirectDependencyEvidence({
      ...options,
      resolutionMode,
    }),
    importRecord: options.importRecord,
    kind: hasResourceEvidence ? 'resource' : 'missing',
    resolutionMode,
  });
}

function isNativeResolvedPath(value: string | undefined): value is string {
  return value !== undefined && isNativeProjectDependencyTarget(value);
}

function hasDirectResolvedFilePath(options: {
  resolvedFilePath: string | undefined;
}): options is { resolvedFilePath: string } {
  return options.resolvedFilePath !== undefined;
}

function isCheckerSourceResolutionTarget(
  target: SemanticResolutionTarget | undefined,
): target is Exclude<SemanticResolutionTarget, null> {
  return target?.resolvedBy === 'checker-source';
}

function hasMatchingCheckerSourceTarget(options: {
  evidence: CanonicalImportResolutionEvidence;
  resolvedFilePath: string;
}): boolean {
  const target = options.evidence.semanticEvidence?.target;
  return (
    isCheckerSourceResolutionTarget(target) &&
    normalizeAbsolutePath(target.resolvedFileName) ===
      normalizeAbsolutePath(options.resolvedFilePath)
  );
}

function isCheckerSourceTarget(options: {
  evidence: CanonicalImportResolutionEvidence;
  resolvedFilePath: string | undefined;
}): options is typeof options & { resolvedFilePath: string } {
  return (
    hasDirectResolvedFilePath(options) &&
    hasMatchingCheckerSourceTarget(options)
  );
}

function isAdmittedDirectTarget(options: {
  evidence: CanonicalImportResolutionEvidence;
  resolvedFilePath: string | undefined;
}): options is typeof options & { resolvedFilePath: string } {
  return (
    isNativeResolvedPath(options.resolvedFilePath) ||
    isCheckerSourceTarget(options)
  );
}

export function collectProjectDependencyRecord(
  options: CollectRecordOptions,
): void {
  let nativeFact: NativeDependencyFact | null | undefined;
  const readNativeFact = () => {
    if (nativeFact === undefined)
      nativeFact = getDirectNativeFact(options) ?? null;
    return nativeFact ?? undefined;
  };
  const projected =
    options.request.purpose === 'runtime-source'
      ? options.request.vueGraphFacts?.runtimeOccurrence(options.importRecord)
      : options.request.vueGraphFacts?.occurrence(options.importRecord);
  let evidence: CanonicalImportResolutionEvidence;
  try {
    evidence =
      projected === undefined
        ? resolveDirectCheckerEvidence(options, readNativeFact)
        : projectVueEvidence(options, projected);
  } catch (error) {
    if (
      options.request.runtimeSourceResolver === undefined ||
      nativeObservationFailureKind(error) === 'input-drift'
    )
      throw error;
    options.collection.failures.push(
      createProjectDependencyFailure({
        importRecord: options.importRecord,
        reason: observationErrorDetail(error),
        request: options.request,
        stage: 'module-resolution',
      }),
    );
    return;
  }
  const resolution = {
    ...options,
    evidence,
    nativeFact: readNativeFact(),
  };
  if (isCollectDirectFailure(resolution)) return;
  const resolved = {
    ...resolution,
    resolvedFilePath: getDirectResolvedFilePath(resolution),
  };
  // Resource observations cannot create a project reference. Ask for an input
  // proof only after the target qualifies for the existing dependency contract.
  if (!isAdmittedDirectTarget(resolved)) {
    addDirectObservation(resolved);
    return;
  }
  const observed = observeDirectRequirement(resolution, projected?.observation);
  const row = {
    ...resolved,
    resolutionMode: getDirectResolutionMode(resolved),
  };
  if (
    isRecordPendingRequirement(row, observed) ||
    isRecordAmbientObservation(row, observed)
  )
    return;
  recordResolvedDependency(row, observed);
}
function projectVueEvidence(
  options: CollectRecordOptions,
  fact: VueGraphOccurrence,
) {
  const context = options.request.context;
  const isRuntimeSource = options.request.purpose === 'runtime-source';
  return lockedCheckerEvidence(
    {
      oxc: null,
      typescript: fact.resolution.target,
      semanticEvidence: {
        ...fact.resolution,
        ...(isRuntimeSource && {
          provenance: 'direct-source' as const,
          sourceRecord: options.importRecord,
        }),
        identityId: context.vueSemanticIdentity!.id,
      },
    },
    {
      compilerOptions: context.compilerOptions,
      context,
      containingFile: normalizeAbsolutePath(options.importRecord.filePath),
    },
    options.importRecord,
  );
}

function recordResolvedDependency(
  options: DirectRecordResolution & {
    resolvedFilePath: string;
    resolutionMode: string;
  },
  observed: ReturnType<typeof observeDirectRequirement>,
): void {
  if (observed.decision.state !== 'decided') return;
  const { typeEvidence, decision } = observed;
  options.collection.dependencies.push(
    createDirectDependency({
      ...options,
      typeEvidence,
      referenceRequirement: decision.value,
    }),
  );
}
