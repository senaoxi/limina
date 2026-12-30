import type { CandidateBuildPlan } from './analysis-admission';
import type { ProjectedCompilationPrerequisite } from './compilation-prerequisite';
import {
  type CompilationReferenceIdentity,
  projectionConsumers,
  projectionDtsSources,
  projections,
} from './compilation-projection';
import { selectProviderIdentity } from './provider-selection';
import type { GovernedSourceUnit } from './types';

interface ProviderInput {
  sources: readonly GovernedSourceUnit[];
  target: string;
  files: readonly string[];
}

interface SourceDtsIndex {
  readonly byConfigPath: ReadonlyMap<string, readonly GovernedSourceUnit[]>;
  readonly length: number;
}

const sourceDtsIndexes = new WeakMap<
  readonly GovernedSourceUnit[],
  SourceDtsIndex
>();

function dtsCandidatesForTarget(
  sources: readonly GovernedSourceUnit[],
  target: string,
): readonly GovernedSourceUnit[] {
  let index = sourceDtsIndexes.get(sources);
  if (index === undefined || index.length !== sources.length) {
    const byConfigPath = new Map<string, GovernedSourceUnit[]>();
    for (const unit of sources) {
      if (!('dtsConfigPath' in unit.buildProjection)) continue;
      const bucket = byConfigPath.get(unit.configPath);
      if (bucket === undefined) {
        byConfigPath.set(unit.configPath, [unit]);
      } else {
        bucket.push(unit);
      }
    }
    index = { byConfigPath, length: sources.length };
    sourceDtsIndexes.set(sources, index);
  }
  return index.byConfigPath.get(target) ?? [];
}

function providerIdentity(unit: GovernedSourceUnit) {
  return {
    checkerName: unit.primaryCheckerName,
    context: unit.context,
    ownedFileNames: unit.ownedFileNames,
    unit,
  };
}

function selectProjectedProviderFromCandidates(
  source: GovernedSourceUnit,
  candidates: readonly GovernedSourceUnit[],
  files: readonly string[],
): GovernedSourceUnit | undefined {
  const local = candidates.find(
    (unit) => unit.primaryCheckerName === source.primaryCheckerName,
  );
  if (local !== undefined) return local;
  const selected = selectProviderIdentity({
    consumerProject: providerIdentity(source),
    providerSourceFilePaths: files,
    targetProjects: candidates.map(providerIdentity),
  });
  return selected.kind === 'selected' ? selected.project.unit : undefined;
}

export function projectedProvider(
  source: GovernedSourceUnit,
  input: ProviderInput,
): GovernedSourceUnit | undefined {
  return selectProjectedProviderFromCandidates(
    source,
    dtsCandidatesForTarget(input.sources, input.target),
    input.files,
  );
}
interface ReferenceBinding {
  source: GovernedSourceUnit;
  provider: GovernedSourceUnit;
  from: string;
  to: string;
}
function hasMatchingReference(
  reference: CompilationReferenceIdentity,
  binding: ReferenceBinding,
): boolean {
  return (
    (reference.kind === 'declaration' || reference.kind === 'output') &&
    reference.from.checkerName === binding.source.primaryCheckerName &&
    reference.to.checkerName === binding.provider.primaryCheckerName &&
    reference.from.sourceConfigPath === binding.source.configPath &&
    reference.to.sourceConfigPath === binding.provider.configPath &&
    (reference.kind === 'output' ||
      (reference.fromConfigPath === binding.from &&
        reference.toConfigPath === binding.to))
  );
}
type Prerequisite = Pick<
  ProjectedCompilationPrerequisite,
  'obligation' | 'targetIdentities' | 'requiredRelation'
>;

function hasDeclarationReference(
  candidate: CandidateBuildPlan,
  source: GovernedSourceUnit,
  prerequisite: Prerequisite,
  references: readonly CompilationReferenceIdentity[] | undefined,
): boolean {
  const provider = selectProjectedProviderFromCandidates(
    source,
    projectionDtsSources(candidate, prerequisite.obligation.targetConfigId!),
    prerequisite.targetIdentities.map((target) => target.lexicalPath),
  );
  if (
    !provider ||
    !('dtsConfigPath' in source.buildProjection) ||
    !('dtsConfigPath' in provider.buildProjection)
  )
    return false;
  const binding = {
    source,
    provider,
    from: source.buildProjection.dtsConfigPath,
    to: provider.buildProjection.dtsConfigPath,
  };
  return references === undefined
    ? source.declarationReferences.has(binding.to)
    : references.some((reference) => hasMatchingReference(reference, binding));
}

function pairKey(from: string, to: string): string {
  return `${from}\0${to}`;
}

// All evidence pages in one synchronous assessment see the same candidate.
// Index its edges once, keeping every Checker-specific binding for each pair.
export function indexCompilationRelations(candidate: CandidateBuildPlan) {
  const keys = (pairs: CandidateBuildPlan['references']) =>
    new Set(pairs.map(({ from, to }) => pairKey(from, to)));
  const declarations = keys(candidate.references);
  const schedules = keys(candidate.schedules);
  const references = projections.get(candidate)?.references;
  const bindings =
    references &&
    Map.groupBy(references, ({ from, to }) =>
      pairKey(from.sourceConfigPath, to.sourceConfigPath),
    );
  return (prerequisite: Prerequisite): boolean => {
    const { consumerConfigId, targetConfigId } = prerequisite.obligation;
    if (targetConfigId === null) return false;
    const key = pairKey(consumerConfigId, targetConfigId);
    if (prerequisite.requiredRelation === 'framework-schedule')
      return schedules.has(key);
    if (!declarations.has(key)) return false;
    const sources = projectionConsumers(candidate, consumerConfigId);
    // An execution projection with no matching edge cannot fall back to the
    // original declaration graph.
    const matches = bindings?.get(key);
    return (
      (bindings === undefined || matches !== undefined) &&
      sources.length > 0 &&
      sources.every((source) =>
        hasDeclarationReference(candidate, source, prerequisite, matches),
      )
    );
  };
}
