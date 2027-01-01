import { nativeDependencyTarget } from './checker-ownership-fact-qualification';
import type {
  CheckerDependencyFact,
  CheckerOwnershipPlan,
} from './checker-ownership-types';
import type { FileOwnerLookup } from './file-owner-lookup';
import { publishDecoded, restoreArchivedFact } from './native-archive-facts';

export interface ArchivedOwnershipFact {
  position: number;
  readonly fact: CheckerDependencyFact;
}

export interface OwnershipFacts {
  facts: CheckerDependencyFact[];
  readFacts?: () => CheckerDependencyFact[];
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

export function partitionOwnership(facts: CheckerDependencyFact[]): {
  active: CheckerDependencyFact[];
  archived: ArchivedOwnershipFact[];
} {
  const archived: ArchivedOwnershipFact[] = [];
  const active: CheckerDependencyFact[] = [];
  for (const [position, fact] of facts.entries()) {
    if (fact.nativeEvidence === undefined || requiresOwnership(fact))
      active.push(fact);
    else archived.push({ position, fact });
  }
  return { active, archived };
}

export function expandOwnership(
  active: readonly CheckerDependencyFact[],
  archived: readonly ArchivedOwnershipFact[],
): CheckerDependencyFact[] {
  const ordered: CheckerDependencyFact[] = [];
  let next = 0;
  const shared = new WeakMap<object, object>();
  for (const row of archived) {
    while (ordered.length < row.position) ordered.push(active[next++]!);
    const { nativeEvidence, ...fact } = row.fact;
    ordered.push(
      Object.freeze({
        nativeEvidence: publishDecoded(nativeEvidence, shared),
        ...restoreArchivedFact(fact, shared),
      }),
    );
  }
  const rows = ordered.concat(active.slice(next));
  Object.freeze(rows);
  return rows;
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

export interface ColoringInputs {
  membership: FileOwnerLookup;
  projects: Map<string, readonly CheckerDependencyFact[]>;
}

const byPlan = new WeakMap<CheckerOwnershipPlan, ColoringInputs>();

// Preserve qualified project slices before the public plan flattens them.
// The aggregate alone cannot identify a project that just lost its last edge.
export function publishColoringInputs(
  plan: CheckerOwnershipPlan,
  configPath: string,
  facts: readonly CheckerDependencyFact[],
  membership: FileOwnerLookup,
): void {
  let entry = byPlan.get(plan);
  if (!entry) {
    entry = { membership, projects: new Map() };
    byPlan.set(plan, entry);
  }
  entry.projects.set(configPath, facts);
}

export function takeColoringInputs(
  plan: CheckerOwnershipPlan,
): ColoringInputs | undefined {
  const entry = byPlan.get(plan);
  byPlan.delete(plan);
  return entry?.projects.size === plan.typeConfigs.size ? entry : undefined;
}
