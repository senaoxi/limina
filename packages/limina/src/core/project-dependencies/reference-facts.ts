import { workflowMode } from '#utils/workflow-mode';
import { currentDaemonGovernanceCollector } from '../../application/analysis/daemon-governance-profile';
import { currentIncrementalTrace } from '../../application/analysis/incremental-trace';
import { currentProfile } from '../../application/analysis/observability';
import type { ReferenceFactOrigin } from '../../profiling/incremental-core';
import { appendVueExecutionInputs } from '../analysis-cache/vue-execution-inputs';
import type { NativeAnalysisEvidence } from '../build-graph/native-analysis-evidence';
import type { ImportRecord } from '../import-analysis/records';
import { managedOutputLookupIdentity } from '../import-graph/managed-output-provider';
import type { NativeFileRequest } from '../typescript-semantic/native-file-requests';
import type {
  ProjectDependency,
  ProjectDependencyCollection,
  ProjectDependencyObservation,
  ProjectDependencyRequest,
} from './contracts';
import { effectiveReferenceInputs } from './declaration-projection';
import { getProjectSemanticCacheIdentity } from './identity';
import { retainNativeObservation } from './native-evidence-retention';
import { projectNativeReferenceFacts } from './native-reference-facts';
import {
  collectProjectDependencies,
  registerNativeConfigContext,
  withDeclarationLoading,
} from './provider';
import { retainReferencePurposeIndexes } from './reference-purpose-index';
import {
  createCollectionContext,
  projectDependencyFactsKey,
  restoreCollectionContext,
} from './semantic-facts';

type NativeReferenceDependency = Pick<
  ProjectDependency,
  | 'importRecord'
  | 'resolvedFilePath'
  | 'targetKind'
  | 'referenceRequirement'
  | 'typeEvidence'
> & {
  readonly nativeFact: {
    readonly nativeEvidence: NativeFileRequest['evidence'];
  };
  readonly evidence?: never;
  readonly supplementalAssessment?: never;
};
export type ReferenceDependency = NativeReferenceDependency | ProjectDependency;

interface ReferenceRead {
  origin: ReferenceFactOrigin;
}

export interface ReferenceGraphFacts {
  readonly archivedEvidence?: NativeAnalysisEvidence;
  readonly declarationEvidence?: ProjectDependencyCollection['declarationEvidence'];
  readonly nativeEvidence?: ProjectDependencyCollection['nativeEvidence'];
  readonly dependencies: readonly ReferenceDependency[];
  readonly referenceInputs: readonly ReferenceDependency[];
  readonly ownershipInputs: readonly ReferenceDependency[];
  readonly unresolvedNativeRecords: readonly {
    readonly record: ImportRecord;
    readonly evidence?: NativeFileRequest['evidence'];
  }[];
  readonly failures: ProjectDependencyCollection['failures'];
  readonly observations: readonly (
    | ProjectDependencyObservation
    | { kind: 'missing'; importRecord: ImportRecord }
  )[];
}

/** One run binds the compiler inventory first. Ownership, context selection and
 * provider selection consume these inputs independently and remain current. */
export function readReferenceGraphFacts(
  input: ProjectDependencyRequest,
): ReferenceGraphFacts {
  const trace = currentIncrementalTrace();
  const collector = currentDaemonGovernanceCollector();
  if (!trace && !collector) return readFacts(input);
  const started = trace?.now();
  const startUs = collector?.now();
  const read: ReferenceRead = { origin: 'unavailable' };
  let result: ReferenceGraphFacts | undefined;
  try {
    result = readFacts(input, read);
    return result;
  } finally {
    if (collector !== undefined && startUs !== undefined) {
      collector.recordProjectSemanticInterval(input.context.configPath, [
        startUs,
        Math.max(startUs, collector.now()),
      ]);
    }
    trace?.emit({
      kind: 'reference-facts',
      config: trace.path(input.context.configPath),
      origin: read.origin,
      outcome: result && result.failures.length === 0 ? 'completed' : 'failed',
      durationUs: trace.elapsed(started),
    });
  }
}

function readFacts(
  input: ProjectDependencyRequest,
  read?: ReferenceRead,
): ReferenceGraphFacts {
  if (input.context.semanticAuthority.family !== 'typescript')
    return readAdapterReferenceFacts(input, read);
  const request = {
    ...input,
    projectSemanticCacheIdentity: getProjectSemanticCacheIdentity(input),
  };
  const key = projectDependencyFactsKey(request);
  const memo = request.caches?.referenceFacts;
  const previous = memo?.get(key);
  const observer = currentProfile();
  const replay = previous?.facts;
  if (
    replay &&
    (replay.archivedEvidence ||
      previous?.context ===
        request.caches?.typeScriptSemanticFactsCache.get(key))
  ) {
    if (read) read.origin = 'memo';
    observer?.metric(
      'graph.reference-facts.native.memo-hits',
      ['project', observer.project(input.context.configPath)],
      'calls',
      1,
    );
    return replay;
  }
  const cached = request.caches?.typeScriptSemanticFactsCache.get(key);
  const retained = cached ?? restoreCollectionContext(request);
  if (read)
    read.origin = cached
      ? 'retained-context'
      : retained
        ? 'restored-context'
        : 'new-context';
  const fresh =
    retained === undefined ? createCollectionContext(request) : undefined;
  const context = retained ?? fresh!;
  try {
    // The dependency-only context owns detached compiler data after collection.
    request.caches?.typeScriptSemanticFactsCache.set(key, context);
    registerNativeConfigContext(request, context);
    let facts: ReferenceGraphFacts | undefined;
    if (observer === undefined) {
      facts = projectNativeReferenceFacts(
        context,
        request.context,
        request.caches?.analysisCache,
      );
    } else {
      const scope = [
        'project',
        observer.project(input.context.configPath),
      ] as const;
      observer.metric(
        'graph.reference-facts.native.projection-attempts',
        scope,
        'calls',
        1,
      );
      facts = observer.sumElapsed(
        'graph.reference-facts.native.projection-elapsed-sum',
        scope,
        () =>
          projectNativeReferenceFacts(
            context,
            request.context,
            request.caches?.analysisCache,
          ),
      );
    }
    if (facts === undefined) return adapterReferenceFacts(request, read);
    retainNativeObservation(request.caches, facts.nativeEvidence);
    memo?.set(key, { context, facts });
    request.caches?.analysisCache?.increment('nativeReferenceFactProjections');
    observer?.metric(
      'graph.reference-facts.native.projections',
      ['project', observer.project(input.context.configPath)],
      'calls',
      1,
    );
    return facts;
  } finally {
    fresh?.dispose();
  }
}

function readAdapterReferenceFacts(
  input: ProjectDependencyRequest,
  read?: ReferenceRead,
): ReferenceGraphFacts {
  const request = withDeclarationLoading(input);
  const memo = request.caches?.referenceFacts;
  if (
    memo === undefined ||
    managedOutputLookupIdentity(request.managedOutputLookup) === undefined
  )
    return adapterReferenceFacts(request, read);
  const key = JSON.stringify([
    getProjectSemanticCacheIdentity(request),
    request.compilationObligationScope,
  ]);
  const vueIdentity = request.context.vueSemanticIdentity;
  const previous = memo.get(key);
  if (previous !== undefined) {
    if (read) read.origin = 'adapter-memo';
    if (vueIdentity && previous.vueIdentity)
      appendVueExecutionInputs(previous.vueIdentity, vueIdentity);
    request.caches?.analysisCache?.increment('collectionReplayHits');
    return previous.facts;
  }
  const facts = adapterReferenceFacts(request, read);
  memo.set(key, { facts, vueIdentity });
  return facts;
}

function adapterReferenceFacts(
  request: ProjectDependencyRequest,
  read?: ReferenceRead,
): ReferenceGraphFacts {
  if (read) read.origin = 'adapter';
  request.caches?.analysisCache?.increment('graphAdapterCollections');
  const observer = currentProfile();
  let collection: ProjectDependencyCollection;
  if (observer === undefined) {
    collection = collectProjectDependencies(request);
  } else {
    const scope = [
      'project',
      observer.project(request.context.configPath),
    ] as const;
    observer.metric(
      'graph.reference-facts.adapter.collections',
      scope,
      'calls',
      1,
    );
    collection = observer.sumElapsed(
      'graph.reference-facts.adapter.collection-elapsed-sum',
      scope,
      () => collectProjectDependencies(request),
    );
  }
  const references = effectiveReferenceInputs(collection);
  const roots = new Set(request.context.fileNames);
  const facts: ReferenceGraphFacts = {
    declarationEvidence: collection.declarationEvidence,
    nativeEvidence: collection.nativeEvidence,
    dependencies: collection.dependencies,
    failures: collection.failures,
    observations: collection.observations,
    referenceInputs: references,
    ownershipInputs:
      collection.nativeEvidence === undefined
        ? references
        : collection.dependencies.filter(
            (dependency) =>
              roots.has(dependency.importRecord.filePath) ||
              dependency.referenceRequirement !== null,
          ),
    unresolvedNativeRecords: collection.nativeEvidence
      ? (collection.declarationClosure?.records ?? []).map((record) => ({
          record,
        }))
      : [],
  };
  if (workflowMode() !== 'legacy')
    retainReferencePurposeIndexes(facts, request.context.configPath, {
      kind: 'adapter',
      contextId:
        collection.declarationEvidence?.contextId ??
        JSON.stringify([
          request.context.configPath,
          request.context.resolverConfigPath,
          request.context.generation,
          request.context.semanticAuthority,
        ]),
      roots,
      closure: collection.declarationClosure,
    });
  return facts;
}
