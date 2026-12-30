import { isBuildCapablePreset } from '#checkers';
import type { NativeEvidenceContext } from '../../domain/analysis/native-context';
import type {
  NativeCoverage,
  NativeFileIdentity,
} from '../../domain/analysis/native-coverage';
import type {
  NativeEvidenceSnapshot,
  NativeRequest,
} from '../../domain/analysis/native-evidence';
import type { NativeCompilationObligation } from '../../domain/analysis/native-obligation';
import { compilerFileKey } from '../typescript-semantic/compiler-coverage';
import {
  nativeCompilerPathPolicy,
  nativeHostContract,
} from '../typescript-semantic/compiler-path-key';
import { qualifiedNativeEvidenceTarget } from '../typescript-semantic/native-fact-qualification';
import type { CandidateBuildPlan } from './analysis-admission';
import {
  hasProjectionSupplement,
  projectionConsumers,
  projectionContext,
  projections,
} from './compilation-projection';
import {
  isCurrentLockedSupplement,
  type SupplementalAssessment,
} from './pending-supplemental-assessment';
import type { GovernedSourceUnit } from './types';
export {
  bindCompilationProjection,
  bindCurrentCompilationContexts,
  bindExecutionCompilationProjection,
} from './compilation-projection';

export type CompilationInputs = Pick<
  NativeEvidenceSnapshot,
  'contexts' | 'obligations' | 'requests' | 'resolutions' | 'coverage'
>;

interface IndexedItem<T> {
  readonly item: T;
  readonly order: number;
}

interface IndexedResolutionTarget {
  readonly key: string | undefined;
  readonly order: number;
  readonly target: NativeFileIdentity;
}

interface CompilationInputIndex {
  readonly caseSensitive: boolean;
  readonly coverageByTargetKey: ReadonlyMap<
    string,
    readonly IndexedItem<NativeCoverage>[]
  >;
  readonly coverageLength: number;
  readonly coverageRef: CompilationInputs['coverage'];
  readonly requestsById: ReadonlyMap<
    string,
    readonly IndexedItem<NativeRequest>[]
  >;
  readonly requestsLength: number;
  readonly requestsRef: CompilationInputs['requests'];
  readonly resolutionsByRequestId: ReadonlyMap<
    string,
    readonly IndexedResolutionTarget[]
  >;
  readonly resolutionsLength: number;
  readonly resolutionsRef: CompilationInputs['resolutions'];
}

const inputIndexes = new WeakMap<CompilationInputs, CompilationInputIndex>();

function verifiedTargetKey(target: NativeFileIdentity): string | undefined {
  return target.physical.state === 'verified'
    ? `${target.physical.canonicalId}\0${target.physical.inputVersion}\0${compilerFileKey(target.lexicalPath)}`
    : undefined;
}

function getCompilationInputIndex(
  snapshot: CompilationInputs,
): CompilationInputIndex {
  const caseSensitive = nativeCompilerPathPolicy().caseSensitive;
  const existing = inputIndexes.get(snapshot);
  if (
    existing !== undefined &&
    existing.caseSensitive === caseSensitive &&
    existing.requestsRef === snapshot.requests &&
    existing.requestsLength === snapshot.requests.length &&
    existing.resolutionsRef === snapshot.resolutions &&
    existing.resolutionsLength === snapshot.resolutions.length &&
    existing.coverageRef === snapshot.coverage &&
    existing.coverageLength === snapshot.coverage.length
  ) {
    return existing;
  }
  const requestsById = new Map<string, IndexedItem<NativeRequest>[]>();
  for (const [order, item] of snapshot.requests.entries()) {
    const bucket = requestsById.get(item.id);
    if (bucket === undefined) {
      requestsById.set(item.id, [{ item, order }]);
    } else {
      bucket.push({ item, order });
    }
  }
  const resolutionsByRequestId = new Map<string, IndexedResolutionTarget[]>();
  for (const [order, resolution] of snapshot.resolutions.entries()) {
    if (resolution.target === null) continue;
    const entry: IndexedResolutionTarget = {
      key: verifiedTargetKey(resolution.target),
      order,
      target: resolution.target,
    };
    const bucket = resolutionsByRequestId.get(resolution.requestId);
    if (bucket === undefined) {
      resolutionsByRequestId.set(resolution.requestId, [entry]);
    } else {
      bucket.push(entry);
    }
  }
  const coverageByTargetKey = new Map<string, IndexedItem<NativeCoverage>[]>();
  for (const [order, item] of snapshot.coverage.entries()) {
    const key = verifiedTargetKey(item.target);
    if (key === undefined) continue;
    const bucket = coverageByTargetKey.get(key);
    if (bucket === undefined) {
      coverageByTargetKey.set(key, [{ item, order }]);
    } else {
      bucket.push({ item, order });
    }
  }
  const built: CompilationInputIndex = {
    caseSensitive,
    coverageByTargetKey,
    coverageLength: snapshot.coverage.length,
    coverageRef: snapshot.coverage,
    requestsById,
    requestsLength: snapshot.requests.length,
    requestsRef: snapshot.requests,
    resolutionsByRequestId,
    resolutionsLength: snapshot.resolutions.length,
    resolutionsRef: snapshot.resolutions,
  };
  inputIndexes.set(snapshot, built);
  return built;
}

export type CompilationRelation =
  | 'declaration-reference'
  | 'framework-schedule';
/**
Shared with the producer: a framework schedule consumes source, not a producer process.
*/
export function shouldUseDeclarationProvider(
  source: GovernedSourceUnit,
  file: string,
): boolean {
  return (
    isBuildCapablePreset(source.primaryCheckerName) &&
    !file.endsWith('.svelte') &&
    !file.endsWith('.astro')
  );
}
export interface ProjectedCompilationPrerequisite {
  readonly snapshot: CompilationInputs;
  readonly obligation: NativeCompilationObligation;
  readonly context: NativeEvidenceContext;
  readonly requests: NativeEvidenceSnapshot['requests'];
  readonly coverage: NativeEvidenceSnapshot['coverage'];
  readonly requiredRelation: CompilationRelation;
  readonly projectionSource: GovernedSourceUnit | undefined;
  readonly targetIdentities: readonly NativeFileIdentity[];
  readonly consumption: 'referenced-project' | 'source-input';
}
interface ProjectionInput {
  index: CompilationInputIndex;
  snapshot: CompilationInputs;
  obligation: NativeCompilationObligation;
  candidate: CandidateBuildPlan;
}
function collectRequests(
  index: CompilationInputIndex,
  requestIds: readonly string[],
): NativeRequest[] {
  if (requestIds.length === 0) return [];
  if (requestIds.length === 1) {
    const bucket = index.requestsById.get(requestIds[0]!);
    return bucket === undefined ? [] : bucket.map((entry) => entry.item);
  }
  const seenIds = new Set<string>();
  const matched: IndexedItem<NativeRequest>[] = [];
  for (const id of requestIds) {
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const bucket = index.requestsById.get(id);
    if (bucket !== undefined) matched.push(...bucket);
  }
  if (matched.length > 1)
    matched.sort((left, right) => left.order - right.order);
  return matched.map((entry) => entry.item);
}
function qualifiedRequests(
  input: ProjectionInput,
  context: NativeEvidenceContext,
  coverage: readonly NativeCoverage[],
): NativeRequest[] | undefined {
  const requests = collectRequests(input.index, input.obligation.requestIds);
  if (
    requests.length === 0 ||
    requests.length !== input.obligation.requestIds.length
  ) {
    return undefined;
  }
  return requests.every((request) =>
    coverageForRequest(input.index, request.id, coverage).some(
      (item) =>
        qualifiedNativeEvidenceTarget(
          {
            requestId: request.id,
            origin: request.origin,
            coverage: item,
            obligation: input.obligation,
          },
          context,
        ) !== null,
    ),
  )
    ? requests
    : undefined;
}
export function projectCompilationPrerequisite(
  snapshot: CompilationInputs,
  obligation: NativeCompilationObligation,
  candidate: CandidateBuildPlan,
): ProjectedCompilationPrerequisite | undefined {
  const context = projectionContext(candidate, obligation.consumerContextId);
  if (context === undefined) return undefined;
  const input: ProjectionInput = {
    index: getCompilationInputIndex(snapshot),
    snapshot,
    obligation,
    candidate,
  };
  return projectQualifiedPrerequisite(input, context);
}
function collectTargetIdentities(
  index: CompilationInputIndex,
  requests: readonly NativeRequest[],
): NativeFileIdentity[] {
  if (requests.length === 0) return [];
  if (requests.length === 1) {
    const bucket = index.resolutionsByRequestId.get(requests[0]!.id);
    return bucket === undefined ? [] : bucket.map((entry) => entry.target);
  }
  const seenIds = new Set<string>();
  const matched: IndexedResolutionTarget[] = [];
  for (const request of requests) {
    if (seenIds.has(request.id)) continue;
    seenIds.add(request.id);
    const bucket = index.resolutionsByRequestId.get(request.id);
    if (bucket !== undefined) matched.push(...bucket);
  }
  if (matched.length > 1)
    matched.sort((left, right) => left.order - right.order);
  return matched.map((entry) => entry.target);
}
function projectQualifiedPrerequisite(
  input: ProjectionInput,
  context: NativeEvidenceContext,
): ProjectedCompilationPrerequisite | undefined {
  if (context.inputs.hostContract !== nativeHostContract()) return undefined;
  const coverage = targetCoverage(input.index, input.obligation);
  const requests = qualifiedRequests(input, context, coverage);
  if (requests === undefined) return undefined;
  const source = projectionSource(input);
  if (isMissingProjection(source, input.candidate)) return undefined;
  const requiredRelation = selectRelation(source, coverage);
  return {
    snapshot: input.snapshot,
    obligation: input.obligation,
    context,
    requests,
    coverage,
    requiredRelation,
    projectionSource: source,
    targetIdentities: collectTargetIdentities(input.index, requests),
    consumption: relationConsumption(requiredRelation),
  };
}
function targetCoverage(
  index: CompilationInputIndex,
  obligation: NativeCompilationObligation,
): NativeCoverage[] {
  const { requestIds } = obligation;
  if (requestIds.length === 0) return [];
  if (requestIds.length === 1) {
    const targets = index.resolutionsByRequestId.get(requestIds[0]!);
    if (targets === undefined) return [];
    if (targets.length === 1) {
      const key = targets[0]!.key;
      if (key === undefined) return [];
      const bucket = index.coverageByTargetKey.get(key);
      return bucket === undefined ? [] : bucket.map((entry) => entry.item);
    }
    const seenOrders = new Set<number>();
    const matched: IndexedItem<NativeCoverage>[] = [];
    for (const target of targets) {
      if (target.key === undefined) continue;
      const bucket = index.coverageByTargetKey.get(target.key);
      if (bucket === undefined) continue;
      for (const entry of bucket) {
        if (seenOrders.has(entry.order)) continue;
        seenOrders.add(entry.order);
        matched.push(entry);
      }
    }
    if (matched.length > 1)
      matched.sort((left, right) => left.order - right.order);
    return matched.map((entry) => entry.item);
  }
  const seenRequestIds = new Set<string>();
  const seenTargetKeys = new Set<string>();
  const seenOrders = new Set<number>();
  const matched: IndexedItem<NativeCoverage>[] = [];
  for (const requestId of requestIds) {
    if (seenRequestIds.has(requestId)) continue;
    seenRequestIds.add(requestId);
    const targets = index.resolutionsByRequestId.get(requestId);
    if (targets === undefined) continue;
    for (const target of targets) {
      if (target.key === undefined || seenTargetKeys.has(target.key)) continue;
      seenTargetKeys.add(target.key);
      const bucket = index.coverageByTargetKey.get(target.key);
      if (bucket === undefined) continue;
      for (const entry of bucket) {
        if (seenOrders.has(entry.order)) continue;
        seenOrders.add(entry.order);
        matched.push(entry);
      }
    }
  }
  if (matched.length > 1)
    matched.sort((left, right) => left.order - right.order);
  return matched.map((entry) => entry.item);
}
function selectRelation(
  source: GovernedSourceUnit | undefined,
  coverage: readonly NativeCoverage[],
): CompilationRelation {
  return source === undefined || source.frameworkCapabilities.length === 0
    ? 'declaration-reference'
    : frameworkRelation(source, coverage);
}
function frameworkRelation(
  source: GovernedSourceUnit,
  coverage: readonly NativeCoverage[],
): CompilationRelation {
  return coverage.every((item) =>
    shouldUseDeclarationProvider(source, item.target.lexicalPath),
  )
    ? 'declaration-reference'
    : 'framework-schedule';
}
function projectionSource(
  input: ProjectionInput,
): GovernedSourceUnit | undefined {
  return projectionConsumers(
    input.candidate,
    input.obligation.consumerConfigId,
  )[0];
}

function coverageForRequest(
  index: CompilationInputIndex,
  requestId: string,
  coverage: readonly NativeCoverage[],
): NativeCoverage[] {
  const targets = index.resolutionsByRequestId.get(requestId);
  if (targets === undefined || coverage.length === 0) return [];
  if (targets.length === 1) {
    const key = targets[0]!.key;
    return key === undefined
      ? []
      : coverage.filter((item) => verifiedTargetKey(item.target) === key);
  }
  const targetKeys = new Set<string>();
  for (const target of targets) {
    if (target.key !== undefined) targetKeys.add(target.key);
  }
  if (targetKeys.size === 0) return [];
  return coverage.filter((item) => {
    const key = verifiedTargetKey(item.target);
    return key !== undefined && targetKeys.has(key);
  });
}

function isMissingProjection(
  source: GovernedSourceUnit | undefined,
  candidate: CandidateBuildPlan,
): boolean {
  return source === undefined || !projections.has(candidate);
}
function relationConsumption(
  relation: CompilationRelation,
): ProjectedCompilationPrerequisite['consumption'] {
  return relation === 'framework-schedule'
    ? 'source-input'
    : 'referenced-project';
}

export function projectSupplementalPrerequisite(
  assessment: SupplementalAssessment,
  candidate: CandidateBuildPlan,
):
  | Pick<
      ProjectedCompilationPrerequisite,
      'obligation' | 'targetIdentities' | 'requiredRelation'
    >
  | undefined {
  if (
    !hasProjectionSupplement(candidate, assessment) ||
    !isCurrentLockedSupplement(assessment)
  )
    return undefined;
  const source = projectionConsumers(
    candidate,
    assessment.obligation.consumerConfigId,
  )[0];
  if (source === undefined || assessment.coverage.state !== 'unique')
    return undefined;
  return {
    obligation: assessment.obligation,
    targetIdentities: [assessment.coverage.target],
    requiredRelation: selectRelation(source, [assessment.coverage]),
  };
}
