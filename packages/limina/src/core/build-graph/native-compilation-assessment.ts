import {
  type NativeCompilationObligation,
  summarizeCompilationObligation,
} from '../../domain/analysis/native-obligation';
import type { CandidateBuildPlan } from './analysis-admission';
import type { CompilationInputs } from './compilation-prerequisite';
import { compilationRelationFor } from './compilation-prerequisite';
import { hasProjectedCompilationReference } from './compilation-reference';

interface AssessmentIndex {
  readonly lockedContexts: ReadonlySet<string>;
  readonly candidateConfigs: ReadonlySet<string>;
  readonly referencePairs: ReadonlySet<string>;
  readonly schedulePairs: ReadonlySet<string>;
  readonly resolutionsByRequestId: ReadonlyMap<
    string,
    CompilationInputs['resolutions'][number][]
  >;
  readonly coveredTargetPaths: ReadonlySet<string>;
}

function pairKey(from: string, to: string): string {
  return `${from}\0${to}`;
}

function buildAssessmentIndex(
  snapshot: CompilationInputs,
  candidate: CandidateBuildPlan,
): AssessmentIndex {
  const lockedContexts = new Set<string>();
  for (const item of snapshot.contexts)
    if (item.authority.phase === 'locked') lockedContexts.add(item.id);
  const candidateConfigs = new Set(candidate.configPaths);
  const referencePairs = new Set<string>();
  for (const pair of candidate.references)
    referencePairs.add(pairKey(pair.from, pair.to));
  const schedulePairs = new Set<string>();
  for (const pair of candidate.schedules)
    schedulePairs.add(pairKey(pair.from, pair.to));
  const resolutionsByRequestId = new Map<
    string,
    CompilationInputs['resolutions'][number][]
  >();
  for (const resolution of snapshot.resolutions) {
    let bucket = resolutionsByRequestId.get(resolution.requestId);
    if (bucket === undefined) {
      bucket = [];
      resolutionsByRequestId.set(resolution.requestId, bucket);
    }
    bucket.push(resolution);
  }
  const coveredTargetPaths = new Set<string>();
  for (const coverage of snapshot.coverage)
    if (coverage.members.length > 0)
      coveredTargetPaths.add(coverage.target.lexicalPath);
  return {
    lockedContexts,
    candidateConfigs,
    referencePairs,
    schedulePairs,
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
  },
): void {
  const configs = result.configs;
  const index = buildAssessmentIndex(snapshot, candidate);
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
    assessObligation({ snapshot, candidate, result, index }, obligation);
  }
}
function assessObligation(
  input: {
    snapshot: CompilationInputs;
    candidate: CandidateBuildPlan;
    result: { unknown: string[]; denied: string[] };
    index: AssessmentIndex;
  },
  obligation: NativeCompilationObligation,
): void {
  const { snapshot, candidate, result, index } = input;
  const state = summarizeCompilationObligation(obligation);
  if (state === 'required' || state === 'already-satisfied')
    assessRequired({ snapshot, candidate, index }, obligation, result.denied);
  else if (state === 'unknown')
    assessUnknown({ snapshot, candidate, index }, obligation, result.unknown);
}
function assessRequired(
  input: {
    snapshot: CompilationInputs;
    candidate: CandidateBuildPlan;
    index: AssessmentIndex;
  },
  obligation: NativeCompilationObligation,
  denied: string[],
): void {
  if (!hasReference(input.snapshot, input.candidate, obligation, input.index))
    denied.push(`Unsatisfied compilation obligation: ${obligation.id}`);
}
function assessUnknown(
  input: {
    snapshot: CompilationInputs;
    candidate: CandidateBuildPlan;
    index: AssessmentIndex;
  },
  obligation: NativeCompilationObligation,
  unknown: string[],
): void {
  const { snapshot, candidate, index } = input;
  if (
    hasReference(snapshot, candidate, obligation, index) ||
    !hasCandidateImpact(snapshot, obligation, index)
  )
    return;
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
  unknown.push(
    `Unproved necessary compilation relation: ${obligation.id}${membership}`,
  );
}

function hasReference(
  snapshot: CompilationInputs,
  candidate: CandidateBuildPlan,
  obligation: NativeCompilationObligation,
  index: AssessmentIndex,
): boolean {
  const relation = compilationRelationFor(snapshot, obligation, candidate);
  if (
    relation === undefined ||
    obligation.targetConfigId === null ||
    !index.candidateConfigs.has(obligation.targetConfigId)
  )
    return false;
  const pairs =
    relation === 'declaration-reference'
      ? index.referencePairs
      : index.schedulePairs;
  return (
    pairs.has(
      pairKey(obligation.consumerConfigId, obligation.targetConfigId),
    ) && hasProjectedCompilationReference(snapshot, obligation, candidate)
  );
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
