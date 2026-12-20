import {
  type NativeCompilationObligation,
  summarizeCompilationObligation,
} from '../../domain/analysis/native-obligation';
import type { CandidateBuildPlan } from './analysis-admission';
import {
  type CompilationInputs,
  projectCompilationPrerequisite,
} from './compilation-prerequisite';
import type { indexCompilationRelations } from './compilation-reference';

interface AssessmentIndex {
  readonly lockedContexts: ReadonlySet<string>;
  readonly resolutionsByRequestId: ReadonlyMap<
    string,
    CompilationInputs['resolutions'][number][]
  >;
  readonly coveredTargetPaths: ReadonlySet<string>;
}

function buildAssessmentIndex(snapshot: CompilationInputs): AssessmentIndex {
  const lockedContexts = new Set<string>();
  for (const item of snapshot.contexts)
    if (item.authority.phase === 'locked') lockedContexts.add(item.id);
  const resolutionsByRequestId = Map.groupBy(
    snapshot.resolutions,
    (resolution) => resolution.requestId,
  );
  const coveredTargetPaths = new Set<string>();
  for (const coverage of snapshot.coverage)
    if (coverage.members.length > 0)
      coveredTargetPaths.add(coverage.target.lexicalPath);
  return {
    lockedContexts,
    resolutionsByRequestId,
    coveredTargetPaths,
  };
}

export function assessRelations(
  snapshot: CompilationInputs,
  candidate: CandidateBuildPlan,
  result: {
    unknown: string[];
    denied: string[];
    configs: ReadonlySet<string>;
    inactive: ReadonlySet<string>;
    candidateConfigs: ReadonlySet<string>;
    hasReference: ReturnType<typeof indexCompilationRelations>;
  },
): void {
  const configs = result.configs;
  const index = buildAssessmentIndex(snapshot);
  for (const obligation of snapshot.obligations) {
    if (
      !index.lockedContexts.has(obligation.consumerContextId) ||
      !configs.has(obligation.consumerConfigId)
    )
      continue;
    if (
      obligation.requestIds.length > 0 &&
      obligation.requestIds.every((id) => result.inactive.has(id))
    )
      continue;
    const state = summarizeCompilationObligation(obligation);
    if (state === 'not-required') continue;
    if (
      obligation.targetConfigId !== null &&
      result.candidateConfigs.has(obligation.targetConfigId)
    ) {
      const prerequisite = projectCompilationPrerequisite(
        snapshot,
        obligation,
        candidate,
      );
      if (prerequisite && result.hasReference(prerequisite)) continue;
    }
    if (state === 'unknown') {
      if (hasCandidateImpact(snapshot, obligation, index))
        result.unknown.push(unknownReason(obligation, index));
    } else {
      result.denied.push(
        `Unsatisfied compilation obligation: ${obligation.id}`,
      );
    }
  }
}

function unknownReason(
  obligation: NativeCompilationObligation,
  index: AssessmentIndex,
): string {
  const targets: string[] = [];
  for (const requestId of obligation.requestIds) {
    const bucket = index.resolutionsByRequestId.get(requestId);
    if (bucket === undefined) continue;
    for (const resolution of bucket)
      if (resolution.target !== null)
        targets.push(resolution.target.lexicalPath);
  }
  const membership =
    obligation.existence.state === 'present' &&
    obligation.existence.proof.ruleOrObservation ===
      'local-type-implementation-input-requires-membership'
      ? `\nLocal types implementation input requires declared source membership or a qualified provider reference: ${targets.join(', ')}. Declare the input in source files/include or provide a supported project mapping.`
      : '';
  return `Unproved necessary compilation relation: ${obligation.id}${membership}`;
}

export function hasCandidateImpact(
  snapshot: CompilationInputs,
  obligation: NativeCompilationObligation,
  index?: AssessmentIndex,
): boolean {
  return (
    obligation.existence.state === 'present' ||
    obligation.targetConfigId !== null ||
    hasUnknownTargetImpact(snapshot, obligation, index)
  );
}
function hasUnknownTargetImpact(
  snapshot: CompilationInputs,
  obligation: NativeCompilationObligation,
  index?: AssessmentIndex,
): boolean {
  if (index !== undefined) {
    for (const requestId of obligation.requestIds) {
      const bucket = index.resolutionsByRequestId.get(requestId);
      if (bucket === undefined) continue;
      for (const resolution of bucket) {
        if (resolution.pathSelection?.state === 'unavailable') return true;
        if (
          resolution.target !== null &&
          index.coveredTargetPaths.has(resolution.target.lexicalPath)
        )
          return true;
      }
    }
    return false;
  }
  const resolutions = snapshot.resolutions.filter((resolution) =>
    obligation.requestIds.includes(resolution.requestId),
  );
  // The consumer has already been matched to the candidate. An unavailable
  // path selection cannot prove that this required source input is irrelevant.
  return (
    resolutions.some(
      (resolution) => resolution.pathSelection?.state === 'unavailable',
    ) || hasCoveredCandidate(snapshot, resolutions)
  );
}
function hasCoveredCandidate(
  snapshot: CompilationInputs,
  resolutions: CompilationInputs['resolutions'],
): boolean {
  return resolutions.some((resolution) =>
    snapshot.coverage.some(
      (coverage) =>
        coverage.target.lexicalPath === resolution.target?.lexicalPath &&
        coverage.members.length > 0,
    ),
  );
}
