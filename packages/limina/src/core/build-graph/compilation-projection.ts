import type { NativeEvidenceContext } from '../../domain/analysis/native-context';
import type { CandidateBuildPlan } from './analysis-admission';
import type { SupplementalAssessment } from './pending-supplemental-assessment';
import type { GovernedSourceUnit } from './types';

export interface CompilationReferenceIdentity {
  from: { sourceConfigPath: string; checkerName: string };
  to: { sourceConfigPath: string; checkerName: string };
  fromConfigPath: string;
  toConfigPath: string;
  kind: string;
}
interface CompilationProjection {
  supplements?: readonly SupplementalAssessment[];
  sources: readonly GovernedSourceUnit[];
  contexts: readonly NativeEvidenceContext[];
  references?: readonly CompilationReferenceIdentity[];
  consumers?: readonly { sourceConfigPath: string; checkerName: string }[];
}
/**
Runtime provenance shared by Core producers and the execution projection. Cache flags confer no authority.
*/
const drafts = new WeakMap<CandidateBuildPlan, CompilationProjection>();
const sealed = new WeakMap<
  CandidateBuildPlan,
  Readonly<CompilationProjection>
>();

interface CompilationProjectionLookup {
  get(
    candidate: CandidateBuildPlan,
  ): Readonly<CompilationProjection> | undefined;
  has(candidate: CandidateBuildPlan): boolean;
}

export const projections: CompilationProjectionLookup = Object.freeze({
  get: (
    candidate: CandidateBuildPlan,
  ): Readonly<CompilationProjection> | undefined =>
    sealed.get(candidate) ?? drafts.get(candidate),
  has: (candidate: CandidateBuildPlan): boolean =>
    sealed.has(candidate) || drafts.has(candidate),
});

export function sealCompilationProjection(
  candidate: CandidateBuildPlan,
): Readonly<CompilationProjection> | undefined {
  const draft = drafts.get(candidate);
  if (draft === undefined) return sealed.get(candidate);
  const projection = Object.freeze({
    sources: Object.freeze([...draft.sources]),
    contexts: Object.freeze([...draft.contexts]),
    ...(draft.supplements && {
      supplements: Object.freeze([...draft.supplements]),
    }),
    ...(draft.references && {
      references: Object.freeze([...draft.references]),
    }),
    ...(draft.consumers && {
      consumers: Object.freeze([...draft.consumers]),
    }),
  });
  sealed.set(candidate, projection);
  drafts.delete(candidate);
  return projection;
}

export function bindCompilationProjection(
  candidate: CandidateBuildPlan,
  sources: readonly GovernedSourceUnit[],
): void {
  drafts.set(candidate, { sources, contexts: [] });
}
export function bindCurrentCompilationContexts(
  candidate: CandidateBuildPlan | undefined,
  contexts: readonly NativeEvidenceContext[],
): void {
  if (candidate === undefined) return;
  const projection = drafts.get(candidate);
  if (projection !== undefined)
    projection.contexts = contexts.filter(
      (context) => context.authority.phase === 'locked',
    );
}
export function bindExecutionCompilationProjection(
  from: CandidateBuildPlan,
  to: CandidateBuildPlan,
  input: Omit<CompilationProjection, 'contexts'>,
): void {
  const projection = projections.get(from);
  if (projection !== undefined) drafts.set(to, { ...projection, ...input });
}
function hasConsumer(
  projection: CompilationProjection,
  source: GovernedSourceUnit,
): boolean {
  return (
    projection.consumers === undefined ||
    projection.consumers.some((consumer) =>
      [
        consumer.sourceConfigPath === source.configPath,
        consumer.checkerName === source.primaryCheckerName,
      ].every(Boolean),
    )
  );
}
export function projectionConsumers(
  candidate: CandidateBuildPlan,
  config: string,
): GovernedSourceUnit[] {
  const projection = projections.get(candidate);
  return projection === undefined
    ? []
    : projection.sources.filter(
        (source) =>
          source.configPath === config && hasConsumer(projection, source),
      );
}

export function bindSupplementalCompilationContexts(
  candidate: CandidateBuildPlan | undefined,
  supplements: readonly SupplementalAssessment[],
): void {
  const projection =
    candidate === undefined ? undefined : drafts.get(candidate);
  if (projection !== undefined) projection.supplements = supplements;
}
