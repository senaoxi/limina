import { workflowMode } from '#utils/workflow-mode';
import {
  currentProfile,
  observeWork,
} from '../../application/analysis/observability';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import type { AnalysisOutcome } from './analysis-outcome';
import {
  isCompilationComplete,
  qualifiedCompilationFacts,
} from './candidate-completeness-seal';
import { projectSupplementalPrerequisite } from './compilation-prerequisite';
import { hasProjectedPrerequisiteReference } from './compilation-reference';
import { assessDeclarationContexts } from './declaration-context-admission';
import { joinEvidenceDiagnostics } from './diagnostic-budget';
import {
  nativeEvidenceEntries,
  nativeQueries,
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
    () => assessObservedPrerequisites(analysis, candidate, configs),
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

function uncertainAdmission(reasons: string[]): Admission {
  return admission(reasons.length > 0 ? 'unavailable' : 'admitted', reasons);
}

function nativeEntries(analysis: DependencyAnalysisResult) {
  return nativeEvidenceEntries(analysis);
}

export class CandidateAdmissionUnavailable extends Error {
  constructor(reasons: readonly string[]) {
    super(joinEvidenceDiagnostics(reasons));
    this.name = 'CandidateAdmissionUnavailable';
  }
}

export function assessCompilationPrerequisites(
  analysis: DependencyAnalysisResult,
  candidate: CandidateBuildPlan,
  configs: ReadonlySet<string>,
): { unknown: string[]; denied: string[] } {
  if (workflowMode() === 'active') {
    try {
      const facts = qualifiedCompilationFacts(analysis, candidate);
      if (facts?.hasCurrentActivity) {
        const isComplete = isCompilationComplete(analysis, candidate, configs);
        const assessment = assessObservedPrerequisites(
          analysis,
          facts.candidate,
          configs,
          facts.entries,
        );
        return isComplete
          ? assessment
          : missingCompilationEvidence(assessment.denied);
      }
    } catch {
      return missingCompilationEvidence();
    }
    return missingCompilationEvidence();
  }
  return assessObservedPrerequisites(analysis, candidate, configs);
}

function missingCompilationEvidence(denied: string[] = []): {
  unknown: string[];
  denied: string[];
} {
  return {
    unknown: ['Compilation evidence is incomplete for the selected scope.'],
    denied,
  };
}

function assessObservedPrerequisites(
  analysis: DependencyAnalysisResult,
  candidate: CandidateBuildPlan,
  configs: ReadonlySet<string>,
  evidenceEntries = nativeEntries(analysis),
): { unknown: string[]; denied: string[] } {
  const result = {
    unknown: [] as string[],
    denied: [] as string[],
    configs,
    inactive: new Set(analysis.inactiveDeclarationRequests),
  };
  for (const evidence of evidenceEntries)
    if (requiresNativeObligationCheck(evidence, configs))
      nativeQueries.assess(evidence, candidate, result);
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
