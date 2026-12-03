import type { ResolvedLiminaInputs } from '#config/runner';
import { workflowMode } from '#utils/workflow-mode';
import type { CandidateBuildPlan } from './analysis-admission';
import { CandidateAdmissionUnavailable } from './analysis-admission';
import { hasSealedCandidate } from './candidate-completeness-seal';
import { bindCompilationProjection } from './compilation-prerequisite';
import { pendingDeclarationValidation } from './declaration-context-admission';
import type { GeneratedGraphPreparationState } from './prepare-state';
import { createGeneratedGraphStructuredError } from './problems';
import { pendingReferenceValidation } from './reference-validation';
import type { GeneratedDependencyEdge, GovernedSourceUnit } from './types';
export function createCandidateBuildPlan(
  sources: readonly GovernedSourceUnit[],
  edges: GeneratedGraphPreparationState['dependencyEdges'],
): CandidateBuildPlan {
  const candidate: CandidateBuildPlan = {
    configPaths: [...new Set(sources.map((source) => source.configPath))],
    schedules: projectedSchedules(edges),
    references: projectedReferences(sources),
  };
  bindCompilationProjection(candidate, sources);
  return candidate;
}

export function assertGeneratedGraphAdmission(options: {
  config: ResolvedLiminaInputs;
  state: GeneratedGraphPreparationState;
  allowPendingFinalValidation?: boolean;
  completenessGap?: string | undefined;
}): void {
  const admission = options.state.dependencyAnalysis.outcome!.buildAdmission;
  if (
    options.allowPendingFinalValidation &&
    admission.state === 'unavailable' &&
    admission.reasons.every((reason) =>
      [pendingDeclarationValidation, pendingReferenceValidation].includes(
        reason,
      ),
    )
  )
    return;
  if (admission.state === 'unavailable')
    throw new CandidateAdmissionUnavailable(admission.reasons);
  if (admission.state !== 'admitted') {
    throw createGeneratedGraphStructuredError({
      config: options.config,
      fallback: 'Failed to prepare generated tsconfig graph.',
      problems: [...admission.reasons],
    });
  }
  if (workflowMode() === 'active' && !hasSealedCandidate(options.state))
    throw new CandidateAdmissionUnavailable([
      options.completenessGap ?? 'Compilation evidence is incomplete.',
    ]);
}

export function projectedSchedules(
  edges: readonly GeneratedDependencyEdge[],
): CandidateBuildPlan['schedules'] {
  return edges
    .filter((edge) => edge.kind === 'framework-schedule')
    .map((edge) => ({ from: edge.fromConfigPath, to: edge.toConfigPath }));
}

export function projectedReferences(
  sources: readonly Pick<
    GovernedSourceUnit,
    'configPath' | 'buildProjection' | 'declarationReferences'
  >[],
): CandidateBuildPlan['references'] {
  const identities = new Map<string, string>();
  for (const source of sources) {
    if ('dtsConfigPath' in source.buildProjection)
      identities.set(source.buildProjection.dtsConfigPath, source.configPath);
  }
  return sources.flatMap((source) =>
    [...source.declarationReferences].flatMap((reference) => {
      const to = identities.get(reference);
      return to === undefined ? [] : [{ from: source.configPath, to }];
    }),
  );
}
