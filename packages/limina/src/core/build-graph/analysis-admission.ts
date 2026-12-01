import {
  currentProfile,
  observeWork,
} from '../../application/analysis/observability';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { NativeCompilationObligation } from '../../domain/analysis/native-obligation';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import type { AnalysisOutcome } from './analysis-outcome';
import {
  compilationRelationFor,
  projectSupplementalPrerequisite,
} from './compilation-prerequisite';
import {
  hasProjectedCompilationReference,
  hasProjectedPrerequisiteReference,
} from './compilation-reference';
import { assessDeclarationContexts } from './declaration-context-admission';
import {
  readNativeAnalysisSnapshot,
  requiresNativeObligationCheck,
} from './native-analysis-payload';
import { pendingReferenceValidation } from './reference-validation';
import type { DependencyAnalysisResult } from './types';

export interface CandidateBuildPlan {
  readonly configPaths: readonly string[];
  readonly schedules: readonly { readonly from: string; readonly to: string }[];
  readonly references: readonly {
    readonly from: string;
    readonly to: string;
  }[];
}
type Prerequisites = Pick<
  AnalysisOutcome,
  'core' | 'governance' | 'graphTransaction'
>;
type Admission = AnalysisOutcome['buildAdmission'];

export function candidateAdmission(
  analysis: DependencyAnalysisResult,
  outcome: Prerequisites,
): Admission {
  if (outcome.governance.state === 'violations')
    return admission('denied', outcome.governance.diagnostics);
  if (analysis.candidate === undefined)
    return admission('unavailable', [
      'No concrete candidate build plan was established.',
    ]);
  return assessCandidate(analysis, analysis.candidate, outcome);
}

function admission(
  state: Admission['state'],
  reasons: readonly string[],
): Admission {
  return {
    scope: 'generated-graph-materialization',
    state,
    reasons: [...new Set(reasons)],
  };
}

function assessCandidate(
  analysis: DependencyAnalysisResult,
  candidate: CandidateBuildPlan,
  outcome: Prerequisites,
): Admission {
  const configs = new Set(candidate.configPaths);
  const unknown = workGaps(configs, outcome);
  const compilation = observeWork(
    currentProfile(),
    'graph.assess.compilation-prerequisites',
    () => assessCompilationPrerequisites(analysis, candidate, configs),
  );
  const declaration = assessDeclarationContexts(analysis, candidate, configs);
  const denied = [...compilation.denied, ...declaration.denied];
  const references = analysis.referenceValidation;
  if (references === undefined) unknown.push(pendingReferenceValidation);
  else if (references.state === 'denied')
    denied.push(...references.diagnostics);
  else if (references.state === 'unavailable')
    unknown.push(...references.diagnostics);
  unknown.push(...declaration.unknown, ...compilation.unknown);
  return denied.length > 0
    ? admission('denied', denied)
    : uncertainAdmission(unknown);
}

function workGaps(
  configs: ReadonlySet<string>,
  outcome: Prerequisites,
): string[] {
  const gaps = [...configs].flatMap((config) =>
    configWorkGaps(config, outcome),
  );
  if (outcome.governance.state === 'unavailable')
    gaps.push('Applicable governance evidence is unavailable.');
  gaps.push(...outcome.graphTransaction.failures);
  return gaps;
}

function configWorkGaps(config: string, outcome: Prerequisites): string[] {
  const locked = outcome.core.entries.find(
    (entry) => entry.configPath === config && entry.phase === 'locked',
  );
  return locked === undefined
    ? [`${config}: locked collection was not scheduled.`]
    : outcome.core.entries
        .filter((entry) => entry.configPath === config && !isCompleted(entry))
        .map(
          (entry) =>
            `${config}: ${entry.reason ?? entry.execution} (${entry.phase})`,
        );
}

function isCompleted(entry: Prerequisites['core']['entries'][number]): boolean {
  return entry.eligibility === 'eligible' && entry.execution === 'completed';
}

function assessRelations(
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

function uncertainAdmission(reasons: string[]): Admission {
  return admission(reasons.length > 0 ? 'unavailable' : 'admitted', reasons);
}

function nativeEntries(analysis: DependencyAnalysisResult) {
  return analysis.nativeEvidence ?? [];
}

export class CandidateAdmissionUnavailable extends Error {
  constructor(reasons: readonly string[]) {
    super(reasons.join('\n\n'));
    this.name = 'CandidateAdmissionUnavailable';
  }
}

export function assessCompilationPrerequisites(
  analysis: DependencyAnalysisResult,
  candidate: CandidateBuildPlan,
  configs: ReadonlySet<string>,
): { unknown: string[]; denied: string[] } {
  const result = {
    unknown: [] as string[],
    denied: [] as string[],
    configs,
    inactive: new Set(analysis.inactiveDeclarationRequests),
  };
  for (const evidence of nativeEntries(analysis))
    if (requiresNativeObligationCheck(evidence, configs))
      assessRelations(readNativeAnalysisSnapshot(evidence), candidate, result);
  const assessments = analysis.supplementalAssessments ?? [];
  for (const assessment of assessments) {
    if (!configs.has(assessment.obligation.consumerConfigId)) continue;
    const prerequisite = projectSupplementalPrerequisite(assessment, candidate);
    if (prerequisite === undefined) {
      result.unknown.push(
        `Unbound supplemental obligation: ${assessment.obligation.id}`,
      );
      continue;
    }
    const state = summarizeCompilationObligation(assessment.obligation);
    if (state === 'not-required') continue;
    if (state === 'unknown') {
      const obligation = assessment.obligation;
      const reason =
        obligation.existence.state === 'unknown'
          ? obligation.existence.gapIds.join(', ')
          : 'reason' in obligation.structure
            ? obligation.structure.reason
            : 'proof-unqualified';
      result.unknown.push(
        `Supplemental obligation unavailable: ${reason}: ${assessment.occurrence.specifier}`,
      );
      continue;
    }
    const pairs =
      prerequisite.requiredRelation === 'declaration-reference'
        ? candidate.references
        : candidate.schedules;
    const isCovered =
      hasProjectedPrerequisiteReference(prerequisite, candidate) &&
      pairs.some(
        (pair) =>
          pair.from === assessment.obligation.consumerConfigId &&
          pair.to === assessment.obligation.targetConfigId,
      );
    if (!isCovered)
      result.denied.push(
        `Unsatisfied supplemental obligation: ${assessment.obligation.id}`,
      );
  }
  return result;
}
