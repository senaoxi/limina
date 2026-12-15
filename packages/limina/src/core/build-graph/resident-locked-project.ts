import { analysisHash } from '#utils/analysis-hash';
import { residentAnalysis } from '#utils/resident-analysis';
import type { DiscoveryRecord } from '../analysis-cache/contracts';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { detachResidentData } from '../analysis-cache/resident-data';
import { canProject } from '../analysis-cache/resident-projection';
import type { ProjectDependencyRequest } from '../project-dependencies/contracts';
import { restoreDependencyEvidence } from '../project-dependencies/evidence';
import { getProjectSemanticCacheIdentity } from '../project-dependencies/identity';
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
import { projectDependencyFactsKey } from '../project-dependencies/semantic-facts';
import type {
  CheckerDependencyFact,
  PromotionInput,
} from './checker-ownership-types';
import { inheritFrameworkDigest } from './producer-handoff';

export interface LockedProjection {
  facts: CheckerDependencyFact[];
  promotionInputs: PromotionInput[];
}

type Proof =
  | { kind: 'native'; reads: DiscoveryRecord[] }
  | { kind: 'framework'; evidence: FrameworkReferenceProof };

interface ProjectRows {
  version: string;
  proof: Proof;
  collection: ReferenceGraphFacts;
  indexes: NonNullable<ReturnType<typeof activeReferencePurposeIndexes>>;
  projection?: LockedProjection;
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
}

export interface ResidentLockedProject {
  capture: (
    collection: ReferenceGraphFacts,
    reads: EpochInputs,
    projection?: LockedProjection,
  ) => void;
  resume: () => ResumedProject | undefined;
}

// Each project is a separate replacement unit. The current compiler and
// discovery reads still qualify the collection before it can supply any work.
export function residentLockedProject(
  request: ProjectDependencyRequest,
  handoffKey: string,
): ResidentLockedProject | undefined {
  const cache = request.caches?.analysisCache;
  const { context } = request;
  if (!canProject(cache) || context.virtualFiles?.size) return undefined;
  const resident = residentAnalysis()!;
  const settings = request.caches?.subscriptionPlan;
  const key = analysisHash([
    'locked',
    cache.identity,
    cache.configVersion,
    context.configPath,
    context.generation,
    settings?.capabilities,
    settings?.products,
  ]);
  const isNative = context.semanticAuthority.family === 'typescript';
  const identity = isNative
    ? projectDependencyFactsKey(request)
    : getProjectSemanticCacheIdentity(request);
  const version = analysisHash([handoffKey, identity]);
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
      if (cache!.inputs.toolchainChanged) return;
      const owned = detachResidentData<ProjectRows>(
        { version, proof, collection, indexes, projection },
        true,
      );
      if (!owned) return;
      bindReferences(owned.data);
      inheritFrameworkDigest(collection, owned.data.collection);
      resident.retain(key, owned.data, owned.bytes, [], 'projection');
    };
    if (isNative) {
      const records = captureNativeReferences(
        request,
        collection,
        identity,
        reads,
      );
      if (records) publish({ kind: 'native', reads: records });
    } else
      captureFrameworkReferences(request, collection, reads, (evidence) =>
        publish({ kind: 'framework', evidence }),
      );
  }

  function resume(): ResumedProject | undefined {
    const row = resident.borrow<ProjectRows>(
      key,
      (candidate) => candidate.version === version,
    );
    if (!row) return undefined;
    let restored;
    if (row.proof.kind === 'native') {
      const reads = new EpochInputs(cache!.inputs);
      if (
        !reads.validateSynchronous(row.proof.reads, cache!.configReads.replay())
      )
        return undefined;
      const collection = resumeNativeReferences(
        request,
        row.collection,
        identity,
      );
      if (!collection) return undefined;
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
    return { ...restored, projection: row.projection };
  }
  return { capture, resume };
}
