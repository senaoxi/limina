import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import {
  type NativeCompilationObligation,
  summarizeCompilationObligation,
} from '../../domain/analysis/native-obligation';
import type { CandidateBuildPlan } from './analysis-admission';
import { compilationRelationFor } from './compilation-prerequisite';
import { hasProjectedCompilationReference } from './compilation-reference';

export function assessRelations(
  snapshot: NativeEvidenceSnapshot,
  candidate: CandidateBuildPlan,
  result: {
    unknown: string[];
    denied: string[];
    configs: ReadonlySet<string>;
    inactive: ReadonlySet<string>;
  },
): void {
  const configs = result.configs;
  const applicable = snapshot.obligations.filter(
    (obligation) =>
      isCandidateObligation(snapshot, obligation, configs) &&
      !(
        obligation.requestIds.length > 0 &&
        obligation.requestIds.every((id) => result.inactive.has(id))
      ),
  );
  for (const obligation of applicable)
    assessObligation({ snapshot, candidate, result }, obligation);
}
function assessObligation(
  input: {
    snapshot: NativeEvidenceSnapshot;
    candidate: CandidateBuildPlan;
    result: { unknown: string[]; denied: string[] };
  },
  obligation: NativeCompilationObligation,
): void {
  const { snapshot, candidate, result } = input;
  const state = summarizeCompilationObligation(obligation);
  if (['required', 'already-satisfied'].includes(state))
    assessRequired({ snapshot, candidate }, obligation, result.denied);
  else if (state === 'unknown')
    assessUnknown({ snapshot, candidate }, obligation, result.unknown);
}
function assessRequired(
  input: { snapshot: NativeEvidenceSnapshot; candidate: CandidateBuildPlan },
  obligation: NativeCompilationObligation,
  denied: string[],
): void {
  if (!hasReference(input.snapshot, input.candidate, obligation))
    denied.push(`Unsatisfied compilation obligation: ${obligation.id}`);
}
function assessUnknown(
  input: { snapshot: NativeEvidenceSnapshot; candidate: CandidateBuildPlan },
  obligation: NativeCompilationObligation,
  unknown: string[],
): void {
  const { snapshot, candidate } = input;
  if (
    hasReference(snapshot, candidate, obligation) ||
    !hasCandidateImpact(snapshot, obligation)
  )
    return;
  const targets = snapshot.resolutions
    .filter((resolution) =>
      obligation.requestIds.includes(resolution.requestId),
    )
    .flatMap((resolution) =>
      resolution.target === null ? [] : [resolution.target.lexicalPath],
    );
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

function isCandidateObligation(
  snapshot: NativeEvidenceSnapshot,
  obligation: NativeCompilationObligation,
  configs: ReadonlySet<string>,
): boolean {
  const context = snapshot.contexts.find(
    (item) => item.id === obligation.consumerContextId,
  );
  return (
    context?.authority.phase === 'locked' &&
    configs.has(obligation.consumerConfigId)
  );
}

function hasReference(
  snapshot: NativeEvidenceSnapshot,
  candidate: CandidateBuildPlan,
  obligation: NativeCompilationObligation,
): boolean {
  const relation = compilationRelationFor(snapshot, obligation, candidate);
  if (relation === undefined) return false;
  const pairs =
    relation === 'declaration-reference'
      ? candidate.references
      : candidate.schedules;
  return [
    hasProjectedCompilationReference(snapshot, obligation, candidate),
    obligation.targetConfigId !== null,
    candidate.configPaths.includes(obligation.targetConfigId!),
    pairs.some(
      (pair) =>
        pair.from === obligation.consumerConfigId &&
        pair.to === obligation.targetConfigId,
    ),
  ].every(Boolean);
}

export function hasCandidateImpact(
  snapshot: NativeEvidenceSnapshot,
  obligation: NativeCompilationObligation,
): boolean {
  return (
    obligation.existence.state === 'present' ||
    obligation.targetConfigId !== null ||
    hasUnknownTargetImpact(snapshot, obligation)
  );
}
function hasUnknownTargetImpact(
  snapshot: NativeEvidenceSnapshot,
  obligation: NativeCompilationObligation,
): boolean {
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
  snapshot: NativeEvidenceSnapshot,
  resolutions: NativeEvidenceSnapshot['resolutions'],
): boolean {
  return resolutions.some((resolution) =>
    snapshot.coverage.some(
      (coverage) =>
        coverage.target.lexicalPath === resolution.target?.lexicalPath &&
        coverage.members.length > 0,
    ),
  );
}
