import {
  decideReferenceRequirement,
  pendingRequirementReason,
  type RequirementDecision,
} from '../dependency-semantics';
import type { CanonicalImportResolutionEvidence } from '../import-analysis/runner';
import type { VueDependencyObservation } from '../vue-semantic/dependency-observation';
import type { DirectRecordResolution } from './direct-dependency-record';
import { createDirectDependencyEvidence } from './evidence';
import { createProjectDependencyFailure } from './failure';

function checkerTarget(evidence: CanonicalImportResolutionEvidence) {
  return evidence.semanticEvidence === undefined
    ? evidence.typeScriptResolution
    : evidence.semanticEvidence.target;
}
export function observeDirectRequirement(
  options: DirectRecordResolution,
  observation?: VueDependencyObservation,
): RequirementDecision {
  return options.request.purpose === 'runtime-source'
    ? { state: 'decided', value: null }
    : observeCompilerRequirement(options, observation);
}

function observeCompilerRequirement(
  options: DirectRecordResolution,
  observation?: VueDependencyObservation,
): RequirementDecision {
  const { nativeFact, evidence } = options;
  if (nativeFact !== undefined) {
    const requirement = nativeFact.referenceRequirement;
    return {
      state: 'decided',
      value: requirement === null ? null : { ...requirement },
    };
  }
  const target = checkerTarget(evidence);
  return target === null
    ? decideReferenceRequirement({ target })
    : queryDirectRequirement(options, observation);
}
function queryDirectRequirement(
  options: DirectRecordResolution,
  observation?: VueDependencyObservation,
): RequirementDecision {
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
  return decideReferenceRequirement({
    target: checkerTarget(options.evidence),
    ...observed,
    requireCompilationObligation:
      options.request.context.semanticAuthority.family === 'vue',
  });
}
export function recordPendingRequirement(
  options: DirectRecordResolution & { resolutionMode: string },
  decision: Extract<RequirementDecision, { state: 'pending' }>,
): void {
  options.collection.failures.push(
    createProjectDependencyFailure({
      evidence: createDirectDependencyEvidence(options),
      decision,
      importRecord: options.importRecord,
      request: options.request,
      stage: 'dependency-semantics',
      reason: pendingRequirementReason(decision),
    }),
  );
}
