import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { freezeNativeData } from '../../domain/analysis/native-evidence-freeze';
import { nativeDependencyTarget } from './checker-ownership-fact-qualification';
import type {
  CheckerDependencyFact,
  CheckerOwnershipPlan,
} from './checker-ownership-types';
import type { NativeAnalysisEvidence } from './native-analysis-evidence';
import { restoreArchivedFact } from './native-archive-facts';

export interface ArchivedOwnershipFact {
  position: number;
  fact: Omit<CheckerDependencyFact, 'nativeEvidence'>;
  request: number;
  coverage: number | null;
  obligation: number | null;
}

export interface OwnershipFacts {
  facts: CheckerDependencyFact[];
  readFacts?: () => CheckerDependencyFact[];
}

function positions<T>(values: readonly T[]): ReadonlyMap<T, number> {
  return new Map(values.map((value, index) => [value, index]));
}

function requiresOwnership(fact: CheckerDependencyFact): boolean {
  return (
    fact.referenceRequirement !== null ||
    fact.supplementalCoverage !== undefined ||
    fact.supplementalAssessment !== undefined ||
    fact.nativeEvidence?.coverage?.state === 'ambiguous' ||
    nativeDependencyTarget(fact) !== null
  );
}

export function partitionOwnership(
  facts: CheckerDependencyFact[],
  snapshot: NativeEvidenceSnapshot,
): { active: CheckerDependencyFact[]; archived: ArchivedOwnershipFact[] } {
  const requests = positions(snapshot.requests.map((row) => row.id));
  const coverageIndex = positions(snapshot.coverage);
  const obligations = positions(snapshot.obligations);
  const archived: ArchivedOwnershipFact[] = [];
  const active: CheckerDependencyFact[] = [];
  for (const [position, original] of facts.entries()) {
    const { nativeEvidence, ...fact } = original;
    if (nativeEvidence === undefined || requiresOwnership(original)) {
      active.push(original);
      continue;
    }
    const request = requests.get(nativeEvidence.requestId);
    const coverage =
      nativeEvidence.coverage && coverageIndex.get(nativeEvidence.coverage);
    const obligation =
      nativeEvidence.obligation && obligations.get(nativeEvidence.obligation);
    if (
      request === undefined ||
      coverage === undefined ||
      obligation === undefined ||
      snapshot.requests[request]!.origin !== nativeEvidence.origin
    )
      active.push(original);
    else archived.push({ position, fact, request, coverage, obligation });
  }
  return { active, archived };
}

export function expandOwnership(
  active: readonly CheckerDependencyFact[],
  archived: readonly ArchivedOwnershipFact[],
  evidence: NativeAnalysisEvidence,
): CheckerDependencyFact[] {
  const ordered: CheckerDependencyFact[] = [];
  let next = 0;
  const snapshot = evidence.snapshot;
  const shared = new WeakMap<object, object>();
  for (const row of archived) {
    while (ordered.length < row.position) ordered.push(active[next++]!);
    const { id: requestId, origin } = snapshot.requests[row.request]!;
    ordered.push(
      Object.freeze({
        nativeEvidence: freezeNativeData({
          requestId,
          origin,
          coverage:
            row.coverage === null ? null : snapshot.coverage[row.coverage]!,
          obligation:
            row.obligation === null
              ? null
              : snapshot.obligations[row.obligation]!,
        }),
        ...restoreArchivedFact(row.fact, shared),
      }),
    );
  }
  return ordered.concat(active.slice(next));
}

const projections = new WeakMap<
  CheckerOwnershipPlan,
  readonly CheckerDependencyFact[]
>();

export function lockedOwnershipFacts(
  plan: CheckerOwnershipPlan,
): readonly CheckerDependencyFact[] {
  return projections.get(plan) ?? plan.dependencyFacts;
}

export function publishOwnershipFacts(
  plan: CheckerOwnershipPlan,
  ownership: OwnershipFacts,
): void {
  const { facts, readFacts } = ownership;
  if (readFacts === undefined) {
    plan.dependencyFacts = facts;
    return;
  }
  projections.set(plan, Object.freeze(facts));
  let all: CheckerDependencyFact[] | undefined;
  Object.defineProperty(plan, 'dependencyFacts', {
    enumerable: true,
    get: () => (all ??= readFacts()),
  });
}
