import {
  decideReferenceRequirement,
  pendingRequirementReason,
  type RequirementDecision,
} from '../dependency-semantics';
import type { CanonicalImportResolutionEvidence } from '../import-analysis/runner';
import type { TypeEvidence } from '../type-evidence/cache';
import type { VueDependencyObservation } from '../vue-semantic/dependency-observation';
import type { DirectRecordResolution } from './direct-dependency-record';
import { createDirectDependencyEvidence } from './evidence';
import { createProjectDependencyFailure } from './failure';

interface DirectObservation {
  typeEvidence?: TypeEvidence;
  decision: RequirementDecision;
}
function checkerTarget(evidence: CanonicalImportResolutionEvidence) {
  return evidence.semanticEvidence === undefined
    ? evidence.typeScriptResolution
    : evidence.semanticEvidence.target;
}
export function observeDirectRequirement(
  options: DirectRecordResolution,
  observation?: VueDependencyObservation,
): DirectObservation {
  return options.request.purpose === 'runtime-source'
    ? { decision: { state: 'decided', value: null } }
    : observeCompilerRequirement(options, observation);
}

function observeCompilerRequirement(
  options: DirectRecordResolution,
  observation?: VueDependencyObservation,
): DirectObservation {
  const { nativeFact, evidence } = options;
  if (nativeFact !== undefined) {
    const requirement = nativeFact.referenceRequirement;
    return {
      typeEvidence: structuredClone(nativeFact.typeEvidence),
      decision: {
        state: 'decided',
        value: requirement === null ? null : { ...requirement },
      },
    };
  }
  const target = checkerTarget(evidence);
  return target === null
    ? { decision: decideReferenceRequirement({ target }) }
    : queryDirectRequirement(options, observation);
}
function queryDirectRequirement(
  options: DirectRecordResolution,
  observation?: VueDependencyObservation,
): DirectObservation {
  const observed =
    observation ??
    options.request.importAnalysis.observeCheckerDependency?.({
      importRecord: options.importRecord,
      resolution: options.evidence,
      context: {
        checkerPresets: [],
        extensions: [...options.request.context.extensions],
        semanticFamily: options.request.context.semanticAuthority.family,
        vueSemanticIdentity: options.request.context.vueSemanticIdentity,
      },
    });
  return {
    decision: decideReferenceRequirement({
      target: checkerTarget(options.evidence),
      ...observed,
      requireCompilationObligation:
        options.request.context.semanticAuthority.family === 'vue',
    }),
  };
}
export function isRecordPendingRequirement(
  options: DirectRecordResolution & { resolutionMode: string },
  observed: DirectObservation,
): boolean {
  if (observed.decision.state !== 'pending') return false;
  options.collection.failures.push(
    createProjectDependencyFailure({
      evidence: createDirectDependencyEvidence(options),
      decision: observed.decision,
      importRecord: options.importRecord,
      request: options.request,
      stage: 'dependency-semantics',
      reason: pendingRequirementReason(observed.decision),
    }),
  );
  return true;
}
export function isRecordAmbientObservation(
  options: DirectRecordResolution & { resolutionMode: string },
  observed: DirectObservation,
): boolean {
  return (
    isDecidedWithoutRequirement(observed) &&
    isAddAmbientObservation(options, observed.typeEvidence)
  );
}
function isAddAmbientObservation(
  options: DirectRecordResolution & { resolutionMode: string },
  typeEvidence: TypeEvidence | undefined,
): boolean {
  if (typeEvidence?.kind !== 'ambient') return false;
  options.collection.observations.push({
    evidence: createDirectDependencyEvidence(options),
    importRecord: options.importRecord,
    resolutionMode: options.resolutionMode,
    kind: 'semantic-only',
    typeEvidence,
  });
  return true;
}

function isDecidedWithoutRequirement(observed: DirectObservation): boolean {
  return (
    observed.decision.state === 'decided' && observed.decision.value === null
  );
}
