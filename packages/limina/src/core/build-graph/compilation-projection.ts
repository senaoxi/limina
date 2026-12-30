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

interface ProjectionIndex {
  readonly consumersLength: number;
  readonly consumersRef: CompilationProjection['consumers'];
  readonly consumerKeys: ReadonlySet<string> | undefined;
  readonly contextsById: ReadonlyMap<string, NativeEvidenceContext>;
  readonly contextsLength: number;
  readonly contextsRef: readonly NativeEvidenceContext[];
  readonly dtsSourcesByConfigPath: ReadonlyMap<
    string,
    readonly GovernedSourceUnit[]
  >;
  readonly sourcesByConfigPath: ReadonlyMap<
    string,
    readonly GovernedSourceUnit[]
  >;
  readonly sourcesLength: number;
  readonly sourcesRef: readonly GovernedSourceUnit[];
  readonly supplementsLength: number;
  readonly supplementsRef: CompilationProjection['supplements'];
  readonly supplementsSet: ReadonlySet<SupplementalAssessment> | undefined;
}

const projectionIndexes = new WeakMap<CompilationProjection, ProjectionIndex>();

function consumerKey(sourceConfigPath: string, checkerName: string): string {
  return `${sourceConfigPath}\0${checkerName}`;
}

function getProjectionIndex(
  projection: Readonly<CompilationProjection>,
): ProjectionIndex {
  const existing = projectionIndexes.get(projection);
  const consumersLength = projection.consumers?.length ?? -1;
  const supplementsLength = projection.supplements?.length ?? -1;
  if (
    existing !== undefined &&
    existing.sourcesRef === projection.sources &&
    existing.sourcesLength === projection.sources.length &&
    existing.contextsRef === projection.contexts &&
    existing.contextsLength === projection.contexts.length &&
    existing.consumersRef === projection.consumers &&
    existing.consumersLength === consumersLength &&
    existing.supplementsRef === projection.supplements &&
    existing.supplementsLength === supplementsLength
  ) {
    return existing;
  }
  const sourcesByConfigPath = new Map<string, GovernedSourceUnit[]>();
  const dtsSourcesByConfigPath = new Map<string, GovernedSourceUnit[]>();
  for (const source of projection.sources) {
    const group = sourcesByConfigPath.get(source.configPath);
    if (group === undefined) {
      sourcesByConfigPath.set(source.configPath, [source]);
    } else {
      group.push(source);
    }
    if (!('dtsConfigPath' in source.buildProjection)) continue;
    const dtsGroup = dtsSourcesByConfigPath.get(source.configPath);
    if (dtsGroup === undefined) {
      dtsSourcesByConfigPath.set(source.configPath, [source]);
    } else {
      dtsGroup.push(source);
    }
  }
  const contextsById = new Map<string, NativeEvidenceContext>();
  for (const context of projection.contexts) {
    if (!contextsById.has(context.id)) {
      contextsById.set(context.id, context);
    }
  }
  const consumerKeys =
    projection.consumers === undefined
      ? undefined
      : new Set(
          projection.consumers.map((consumer) =>
            consumerKey(consumer.sourceConfigPath, consumer.checkerName),
          ),
        );
  const supplementsSet =
    projection.supplements === undefined
      ? undefined
      : new Set(projection.supplements);
  const built: ProjectionIndex = {
    consumersLength,
    consumersRef: projection.consumers,
    consumerKeys,
    contextsById,
    contextsLength: projection.contexts.length,
    contextsRef: projection.contexts,
    dtsSourcesByConfigPath,
    sourcesByConfigPath,
    sourcesLength: projection.sources.length,
    sourcesRef: projection.sources,
    supplementsLength,
    supplementsRef: projection.supplements,
    supplementsSet,
  };
  projectionIndexes.set(projection, built);
  return built;
}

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
  if (projection === undefined) return;
  projection.contexts = contexts.filter(
    (context) => context.authority.phase === 'locked',
  );
  projectionIndexes.delete(projection);
}
export function bindExecutionCompilationProjection(
  from: CandidateBuildPlan,
  to: CandidateBuildPlan,
  input: Omit<CompilationProjection, 'contexts'>,
): void {
  const projection = projections.get(from);
  if (projection !== undefined) drafts.set(to, { ...projection, ...input });
}

export function projectionContext(
  candidate: CandidateBuildPlan,
  contextId: string,
): NativeEvidenceContext | undefined {
  const projection = projections.get(candidate);
  return projection === undefined
    ? undefined
    : getProjectionIndex(projection).contextsById.get(contextId);
}

export function projectionDtsSources(
  candidate: CandidateBuildPlan,
  config: string,
): readonly GovernedSourceUnit[] {
  const projection = projections.get(candidate);
  return projection === undefined
    ? []
    : (getProjectionIndex(projection).dtsSourcesByConfigPath.get(config) ?? []);
}

export function hasProjectionSupplement(
  candidate: CandidateBuildPlan,
  assessment: SupplementalAssessment,
): boolean {
  const projection = projections.get(candidate);
  return (
    projection !== undefined &&
    (getProjectionIndex(projection).supplementsSet?.has(assessment) ?? false)
  );
}

export function projectionConsumers(
  candidate: CandidateBuildPlan,
  config: string,
): GovernedSourceUnit[] {
  const projection = projections.get(candidate);
  if (projection === undefined) return [];
  const index = getProjectionIndex(projection);
  const matchingSources = index.sourcesByConfigPath.get(config);
  if (matchingSources === undefined) return [];
  const consumers = index.consumerKeys;
  return consumers === undefined
    ? [...matchingSources]
    : matchingSources.filter((source) =>
        consumers.has(
          consumerKey(source.configPath, source.primaryCheckerName),
        ),
      );
}

export function bindSupplementalCompilationContexts(
  candidate: CandidateBuildPlan | undefined,
  supplements: readonly SupplementalAssessment[],
): void {
  const projection =
    candidate === undefined ? undefined : drafts.get(candidate);
  if (projection === undefined) return;
  projection.supplements = supplements;
  projectionIndexes.delete(projection);
}
