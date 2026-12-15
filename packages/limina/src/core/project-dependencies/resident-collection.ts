import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { currentProfile } from '../../application/analysis/observability';
import type { DiscoveryRecord } from '../analysis-cache/contracts';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { isDecodedRecord } from '../analysis-cache/record-table';
import {
  canProject,
  residentProjection,
} from '../analysis-cache/resident-projection';
import type { VueContextRecord } from '../analysis-cache/vue-contracts';
import { peekVueExecutionInputs } from '../analysis-cache/vue-execution-inputs';
import { managedOutputLookupIdentity } from '../import-graph/managed-output-provider';
import type {
  ProjectDependencyCollection,
  ProjectDependencyRequest,
} from './contracts';
import { restoreDependencyEvidence } from './evidence';
import { getProjectSemanticCacheIdentity } from './identity';

interface ProjectRows {
  collection: ProjectDependencyCollection;
  reads: DiscoveryRecord[];
}

const recordVersions = new WeakMap<VueContextRecord, string>();

function vueRecordVersion(record: VueContextRecord): string {
  const previous = recordVersions.get(record);
  if (previous !== undefined) return previous;
  const stamp = analysisHash([
    record.adapter,
    record.environment.typeRootsHash,
    record.dependencies,
    record.members,
    Object.entries(record.declarationCoverage).sort(([a], [b]) =>
      compareCodeUnits(a, b),
    ),
    Object.entries(record.generated).sort(([a], [b]) => compareCodeUnits(a, b)),
    record.queryIds,
    record.moduleContextId,
  ]);
  if (isDecodedRecord(record)) recordVersions.set(record, stamp);
  return stamp;
}

export function vueDependencyVersion(
  request: ProjectDependencyRequest,
  record: VueContextRecord,
): string {
  return analysisHash([
    getProjectSemanticCacheIdentity(request),
    vueRecordVersion(record),
  ]);
}

function restoreCollection(collection: ProjectDependencyCollection): void {
  for (const row of collection.dependencies)
    restoreDependencyEvidence(row.evidence);
  const references = collection.referenceInputs ?? [];
  for (const row of references) restoreDependencyEvidence(row.evidence);
  for (const row of collection.observations)
    restoreDependencyEvidence(row.evidence);
}

// The caller first asks the compiler provider to qualify and bind its graph.
// Additional reads (notably unresolved paths and source bindings) are replayed
// separately into this request. Declaration obligations are collected later.
export function projectVueDependencies(
  request: ProjectDependencyRequest,
  collect: () => ProjectDependencyCollection,
): ProjectDependencyCollection {
  const analysis = request.caches?.analysisCache;
  const identity = request.context.vueSemanticIdentity;
  if (
    identity === undefined ||
    request.residentOwner === 'locked-project' ||
    !canProject(analysis) ||
    request.compilationObligationScope !== 'generated-declaration-project-v1' ||
    request.purpose ||
    managedOutputLookupIdentity(request.managedOutputLookup) === undefined ||
    request.runtimeSourceResolver ||
    request.context.virtualFiles?.size ||
    !analysis.vue.supports(identity)
  )
    return collect();
  const candidate = residentProjection<ProjectRows>(
    analysis,
    'project-dependencies',
    request.context.configPath,
  );
  const record =
    request.vueGraphFacts && analysis.vue.boundGraphRecord(identity);
  if (record?.complete) {
    const stamp = vueDependencyVersion(request, record);
    const shared = candidate.borrow(stamp);
    const prior = shared ?? candidate.read(stamp);
    const current = new EpochInputs(analysis.inputs);
    if (
      prior &&
      current.validateSynchronous(prior.reads, analysis.configReads.replay())
    ) {
      current.publish();
      if (shared === undefined) {
        restoreCollection(prior.collection);
      } else {
        const profile = currentProfile();
        profile?.metric(
          'daemon.project-dependencies.borrowed',
          ['project', profile.project(request.context.configPath)],
          'calls',
          1,
        );
      }
      candidate.hit();
      // Declaration evidence and reference selection belong to this request.
      return { ...prior.collection };
    }
  }
  const observations = new EpochInputs();
  const collection = observations.collect(collect);
  // The provider independently rebinds its own compiler observations on
  // graph admission. Keeping them here as well would replay cold Program
  // construction reads on every warm request.
  const reads = observations.snapshot({
    coveredBy: peekVueExecutionInputs(identity),
  });
  if (
    reads !== undefined &&
    collection.failures.length === 0 &&
    !collection.nativeEvidence &&
    collection.dependencies.every(
      (row) => !(row.nativeFact || row.supplementalAssessment),
    )
  ) {
    const data = { ...collection };
    analysis.vue.afterCapture(identity, (context) => {
      if (!context.complete) return;
      const stamp = vueDependencyVersion(request, context);
      const rows = { collection: data, reads };
      candidate.retain(stamp, rows, (owned) =>
        restoreCollection(owned.collection),
      );
    });
  }
  return collection;
}
