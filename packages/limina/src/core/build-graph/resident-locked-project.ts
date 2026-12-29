import { residentAnalysis } from '#utils/resident-analysis';
import { activeProjectBatch } from '../analysis-cache/batch-observation';
import type { DiscoveryRecord } from '../analysis-cache/contracts';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { detachResidentData } from '../analysis-cache/resident-data';
import type { ProjectDependencyRequest } from '../project-dependencies/contracts';
import { restoreDependencyEvidence } from '../project-dependencies/evidence';
import type { ReferenceGraphFacts } from '../project-dependencies/reference-facts';
import {
  activeReferencePurposeIndexes,
  bindResidentReferenceIndexes,
} from '../project-dependencies/reference-purpose-index';
import {
  captureFrameworkReferences,
  type FrameworkReferenceProof,
  resumeFrameworkReferences,
} from '../project-dependencies/resident-framework';
import {
  captureNativeReferences,
  resumeNativeReferences,
} from '../project-dependencies/resident-native';
import { projectCheckerTargets } from './checker-component-schedule';
import type { LockedProjectOptions } from './checker-ownership-locked-facts';
import type {
  CheckerDependencyFact,
  PromotionInput,
} from './checker-ownership-types';
import {
  bindLockedState,
  captureLockedState,
  lockedProjectSlot,
  type LockedProjectState,
} from './locked-project-state';
import { inheritFrameworkDigest } from './producer-handoff';
import { primeReferenceInputs } from './producer-reference-inputs';

export interface LockedProjection {
  facts: CheckerDependencyFact[];
  promotionInputs: PromotionInput[];
}

type Proof =
  | { kind: 'native'; reads: DiscoveryRecord[] }
  | { kind: 'framework'; evidence: FrameworkReferenceProof };

interface ProjectRows {
  state: LockedProjectState;
  proof: Proof;
  collection: ReferenceGraphFacts;
  indexes: NonNullable<ReturnType<typeof activeReferencePurposeIndexes>>;
  projection?: LockedProjection;
}

function bindGraphRow(options: LockedProjectOptions, row: ProjectRows): void {
  if (options.caches.subscriptionPlan?.products.includes('graph'))
    activeProjectBatch()?.bindLockedRow(options.project.configPath, row);
}

function bindReferences(row: ProjectRows): void {
  const { collection } = row;
  for (const items of [
    collection.dependencies,
    collection.referenceInputs,
    collection.observations,
  ])
    for (const item of items)
      if ('evidence' in item && item.evidence)
        restoreDependencyEvidence(item.evidence);
  bindResidentReferenceIndexes(collection, row.indexes);
}

export interface ResumedProject {
  reads: EpochInputs;
  collection: ReferenceGraphFacts;
  projection?: LockedProjection;
  resident?: ResidentLockedProject;
}

export interface ResidentLockedProject {
  capture: (
    collection: ReferenceGraphFacts,
    reads: EpochInputs,
    projection?: LockedProjection,
  ) => void;
}

// Each project is a separate replacement unit. The current compiler and
// discovery reads still qualify the collection before it can supply any work.
export function residentLockedProject(
  options: LockedProjectOptions,
  request: ProjectDependencyRequest,
  handoffKey?: string,
): ResidentLockedProject | undefined {
  const slot = lockedProjectSlot(options);
  if (!slot) return undefined;
  const state = captureLockedState(slot.definition, request, handoffKey);
  return captureProject(options, request, slot.key, state);
}

function captureProject(
  options: LockedProjectOptions,
  request: ProjectDependencyRequest,
  key: string,
  state: LockedProjectState,
): ResidentLockedProject {
  const cache = options.caches.analysisCache!;
  const resident = residentAnalysis()!;
  function capture(
    collection: ReferenceGraphFacts,
    reads: EpochInputs,
    projection?: LockedProjection,
  ): void {
    if (
      collection.archivedEvidence ||
      collection.failures.length > 0 ||
      collection.nativeEvidence?.failures.length
    )
      return;
    const indexes = activeReferencePurposeIndexes(collection);
    if (!indexes) return;
    const publish = (proof: Proof) => {
      if (cache.inputs.toolchainChanged) return;
      const owned = detachResidentData<ProjectRows>(
        { state, proof, collection, indexes, projection },
        true,
        collection.nativeEvidence?.coverageIndexes,
      );
      if (!owned) return;
      bindReferences(owned.data);
      inheritFrameworkDigest(collection, owned.data.collection);
      // Only the detached copy can own these indexes after this generation.
      const membership = options.workspaceSourceBoundary.governance?.membership;
      const facts = owned.data.projection?.facts;
      if (facts && membership) projectCheckerTargets(facts, membership);
      if (
        facts &&
        options.caches.subscriptionPlan?.products.includes('graph') !== false
      )
        primeReferenceInputs(owned.data.indexes.declarationReference);
      resident.retain(key, owned.data, owned.bytes, [], 'projection');
      bindGraphRow(options, owned.data);
    };
    if (state.nativeKey === undefined) {
      captureFrameworkReferences(request, collection, reads, (evidence) =>
        publish({ kind: 'framework', evidence }),
      );
    } else {
      const records = captureNativeReferences(
        request,
        collection,
        state.nativeKey,
        reads,
      );
      if (records) publish({ kind: 'native', reads: records });
    }
  }

  return { capture };
}

export function currentLockedProject(options: LockedProjectOptions):
  | {
      request: ProjectDependencyRequest;
      accepted: ResumedProject;
      handoffKey?: string;
    }
  | undefined {
  const slot = lockedProjectSlot(options);
  if (!slot) return undefined;
  const row = residentAnalysis()!.borrow<ProjectRows>(
    slot.key,
    (candidate) => candidate.state.definition === slot.definition,
  );
  if (!row) return undefined;
  const request = bindLockedState(options, row.state);
  if (!request) return undefined;
  const cache = options.caches.analysisCache!;
  let restored;
  if (row.proof.kind === 'native') {
    const reads = new EpochInputs(cache.inputs);
    if (!reads.validateSynchronous(row.proof.reads, cache.configReads.replay()))
      return undefined;
    const state =
      row.state.boundary === options.workspaceSourceBoundary.identity
        ? row.state
        : captureLockedState(slot.definition, request);
    const collection = resumeNativeReferences(
      request,
      row.collection,
      state.nativeKey!,
      state === row.state ? undefined : reads,
    );
    if (!collection) return undefined;
    if (state !== row.state) {
      return {
        request,
        accepted: {
          reads,
          collection,
          resident: captureProject(options, request, slot.key, state),
        },
      };
    }
    restored = { reads, collection };
  } else {
    restored = resumeFrameworkReferences(
      request,
      row.collection,
      row.proof.evidence,
    );
    if (!restored) return undefined;
  }
  bindResidentReferenceIndexes(restored.collection, row.indexes);
  inheritFrameworkDigest(row.collection, restored.collection);
  bindGraphRow(options, row);
  return {
    request,
    handoffKey: row.state.handoffKey,
    accepted: { ...restored, projection: row.projection },
  };
}
