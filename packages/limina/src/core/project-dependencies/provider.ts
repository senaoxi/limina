import { normalizeAbsolutePath } from '#utils/path';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { PathBindingReplay } from '../analysis-cache/directory-fingerprint';
import { analysisHash, nativeContextId } from '../analysis-cache/identity';
import { hasQualifiedNativeContext } from '../analysis-cache/restored-context';
import { appendVueExecutionInputs } from '../analysis-cache/vue-execution-inputs';
import type { ArchivedNativeSnapshot } from '../build-graph/native-analysis-payload';
import { collectDeclarationCompilationEvidence } from '../declaration-governance/evidence';
import { managedOutputLookupIdentity } from '../import-graph/managed-output-provider';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { withVueDeclarationLoading } from '../vue-semantic/loading-identity';
import {
  cloneProjectDependencyCollection,
  getProjectSemanticCacheIdentity,
} from './cache';
import type {
  NativeContextArchiveBinding,
  ProjectDependency,
  ProjectDependencyCaches,
  ProjectDependencyCollection,
  ProjectDependencyObservation,
  ProjectDependencyRequest,
} from './contracts';
import { collectionReferenceInputs } from './declaration-projection';
import { getWorkspaceSourceBoundarySnapshotIdentity } from './identity';
import { retainNativeObservation } from './native-evidence-retention';
import {
  bindNativeRuntimeReceiptMemo,
  nativeRuntimeReceiptMemo,
} from './native-runtime-receipts';
import { collectProjectDependencyFile } from './preparation';
import {
  collectionProject,
  createCollectionContext,
  projectDependencyFactsKey,
  restoreCollectionContext,
} from './semantic-facts';
import { collectSupportContributions } from './support-contributions';

interface CollectionReplay {
  collection: ProjectDependencyCollection;
  vueIdentity: ProjectDependencyRequest['context']['vueSemanticIdentity'];
}

const collectionReplays = new WeakMap<
  ProjectDependencyCaches,
  Map<string, CollectionReplay>
>();

/**
Reuse owned collections only within one synchronous, read-only projection.
*/
export function withProjectDependencyReplay<T>(
  caches: ProjectDependencyCaches,
  collect: () => T,
): T {
  const isActive = collectionReplays.has(caches);
  if (!isActive) collectionReplays.set(caches, new Map());
  try {
    return collect();
  } finally {
    if (!isActive) collectionReplays.delete(caches);
  }
}

function createEmptyCollection(): ProjectDependencyCollection {
  return { dependencies: [], failures: [], observations: [] };
}
function getCachedCollection(options: {
  cacheKey: string;
  request: ProjectDependencyRequest;
}): ProjectDependencyCollection | undefined {
  if (
    managedOutputLookupIdentity(options.request.managedOutputLookup) ===
    undefined
  )
    return undefined;
  const caches = options.request.caches;
  return caches === undefined
    ? undefined
    : readCachedCollection(caches, options.cacheKey, options.request.context);
}
function readCachedCollection(
  caches: ProjectDependencyCaches,
  key: string,
  context: ProjectDependencyRequest['context'],
): ProjectDependencyCollection | undefined {
  if (caches.analysisCache === undefined) {
    const cached = caches.projectDependencyCache.get(key);
    return cached === undefined
      ? undefined
      : cloneProjectDependencyCollection(cached);
  }
  const replay = collectionReplays.get(caches)?.get(key);
  if (replay === undefined) return undefined;
  if (
    replay.vueIdentity !== undefined &&
    context.vueSemanticIdentity !== undefined
  )
    appendVueExecutionInputs(replay.vueIdentity, context.vueSemanticIdentity);
  caches.analysisCache.increment('collectionReplayHits');
  return cloneProjectDependencyCollection(replay.collection);
}

function cacheCollection(options: {
  cacheKey: string;
  collection: ProjectDependencyCollection;
  request: ProjectDependencyRequest;
}): void {
  retainNativeObservation(
    options.request.caches,
    options.collection.nativeEvidence,
  );
  collectionReferenceInputs(options.collection);
  if (
    managedOutputLookupIdentity(options.request.managedOutputLookup) ===
    undefined
  )
    return;
  const caches = options.request.caches;
  if (caches === undefined) return;
  if (caches.analysisCache === undefined) {
    caches.projectDependencyCache.set(
      options.cacheKey,
      cloneProjectDependencyCollection(options.collection),
    );
    return;
  }
  collectionReplays.get(caches)?.set(options.cacheKey, {
    collection: cloneProjectDependencyCollection(options.collection),
    vueIdentity: options.request.context.vueSemanticIdentity,
  });
}

function deduplicateFailures(collection: ProjectDependencyCollection): void {
  collection.failures = new Map(
    collection.failures.map((failure) => [failure.identity, failure]),
  )
    .values()
    .toArray();
}

export function nativeConfigContextKey(
  context: ProjectDependencyRequest['context'],
): string {
  const virtuals =
    context.virtualFiles === undefined || context.virtualFiles.size === 0
      ? null
      : analysisHash(Array.from(context.virtualFiles));
  // Preserve `compilerOptions.paths` declaration order by using order-preserving JSON hashing.
  return JSON.stringify([
    normalizeAbsolutePath(context.configPath),
    normalizeAbsolutePath(context.resolverConfigPath),
    context.generation,
    analysisHash(effectiveCompilerOptions(context.compilerOptions)),
    context.semanticAuthority.family,
    context.analysisChecker ?? 'tsc',
    context.fileNames.map(normalizeAbsolutePath),
    context.references,
    getWorkspaceSourceBoundarySnapshotIdentity(context.workspaceSourceBoundary),
    virtuals,
  ]);
}

export function lookupSharedNativeContext(request: ProjectDependencyRequest):
  | {
      context: NonNullable<
        ProjectDependencyRequest['typeScriptSemanticContext']
      >;
      isArchived: boolean;
    }
  | undefined {
  if (request.context.semanticAuthority.family !== 'typescript')
    return undefined;
  const memo = request.caches?.nativeContextsByConfig?.get(
    nativeConfigContextKey(request.context),
  );
  if (memo === undefined) return undefined;
  if (memo.kind === 'live') return { context: memo.context, isArchived: false };
  // Borrow the proof under the compilation scope that produced it.
  const context = request.caches?.analysisCache?.borrowCurrentContext(
    collectionProject({
      ...request,
      compilationObligationScope: memo.binding.compilationObligationScope,
    }),
    memo.binding,
  );
  if (context === undefined) return undefined;
  bindNativeRuntimeReceiptMemo(context, memo.runtimeReceipts);
  return { context, isArchived: true };
}

export function registerNativeConfigContext(
  request: ProjectDependencyRequest,
  context: NonNullable<ProjectDependencyRequest['typeScriptSemanticContext']>,
): void {
  if (request.context.semanticAuthority.family !== 'typescript') return;
  const contexts = request.caches?.nativeContextsByConfig;
  if (contexts === undefined) return;
  const key = nativeConfigContextKey(request.context);
  const previous = contexts.get(key);
  if (previous?.kind === 'live' && previous.context === context) return;
  contexts.set(key, {
    kind: 'live',
    context,
    binding: sourceArchiveBinding(request, context),
  });
}

function sourceArchiveBinding(
  request: ProjectDependencyRequest,
  context: NonNullable<ProjectDependencyRequest['typeScriptSemanticContext']>,
): NativeContextArchiveBinding | undefined {
  const { configPath, resolverConfigPath } = request.context;
  return configPath === resolverConfigPath
    ? qualifiedArchiveBinding(request, context)
    : undefined;
}

function qualifiedArchiveBinding(
  request: ProjectDependencyRequest,
  context: NonNullable<ProjectDependencyRequest['typeScriptSemanticContext']>,
): NativeContextArchiveBinding | undefined {
  const snapshot = context.nativeEvidence;
  const evidence = snapshot?.contexts[0];
  if (
    request.caches?.analysisCache === undefined ||
    (request.context.virtualFiles?.size ?? 0) !== 0 ||
    snapshot?.run !== 'completed' ||
    snapshot.contexts.length !== 1 ||
    evidence?.authority.phase !== 'locked' ||
    evidence.authority.family !== 'typescript' ||
    !hasQualifiedNativeContext(context)
  )
    return undefined;
  return {
    recordId: nativeContextId(collectionProject(request)),
    evidenceContextId: evidence.id,
    compilationObligationScope: request.compilationObligationScope,
  };
}

export function archivePhysicalDeclarationContext(
  request: ProjectDependencyRequest,
  snapshot: NativeEvidenceSnapshot | undefined,
): ArchivedNativeSnapshot | undefined {
  const caches = request.caches;
  const contexts = caches?.nativeContextsByConfig;
  const { configPath, resolverConfigPath, semanticAuthority } = request.context;
  const proof = snapshot?.contexts[0];
  if (
    configPath === resolverConfigPath ||
    contexts === undefined ||
    snapshot === undefined ||
    caches?.analysisCache === undefined ||
    semanticAuthority.family !== 'typescript' ||
    request.compilationObligationScope !== 'generated-declaration-project-v1' ||
    proof?.inputs.config !== configPath ||
    proof.inputs.sourceConfig !== resolverConfigPath
  )
    return undefined;
  const key = nativeConfigContextKey(request.context);
  const memo = contexts.get(key);
  if (memo?.kind !== 'live' || memo.context.nativeEvidence !== snapshot)
    return undefined;
  const binding = qualifiedArchiveBinding(request, memo.context);
  if (
    binding === undefined ||
    !caches.analysisCache.hasArchivedContext(
      binding.recordId,
      binding.evidenceContextId,
    )
  )
    return undefined;
  const factsKey = projectDependencyFactsKey(request);
  if (caches.typeScriptSemanticFactsCache.get(factsKey) === memo.context)
    caches.typeScriptSemanticFactsCache.delete(factsKey);
  contexts.set(key, {
    kind: 'archived',
    binding,
    runtimeReceipts: nativeRuntimeReceiptMemo(memo.context),
  });
  const analysisCache = caches.analysisCache;
  return caches.nativeObservations?.archive(snapshot, () =>
    analysisCache.archiveNativeSnapshot(binding, snapshot),
  );
}

function collectProjectDependenciesWithNewContext(options: {
  factsCacheKey: string;
  request: ProjectDependencyRequest;
}): ProjectDependencyCollection {
  const collection = createEmptyCollection();
  const typeScriptSemanticContext = createCollectionContext(options.request);
  const semanticRequest = {
    ...options.request,
    typeScriptSemanticContext,
  };
  try {
    for (const fileName of options.request.context.fileNames) {
      collectProjectDependencyFile({
        collection,
        fileName,
        request: semanticRequest,
      });
    }
    collectSupportContributions(collection, semanticRequest);
    options.request.caches?.typeScriptSemanticFactsCache.set(
      options.factsCacheKey,
      typeScriptSemanticContext,
    );
    registerNativeConfigContext(options.request, typeScriptSemanticContext);
  } finally {
    typeScriptSemanticContext.dispose();
  }
  deduplicateFailures(collection);
  return collection;
}

function collectProjectDependenciesWithContext(options: {
  request: ProjectDependencyRequest;
  factsCacheKey: string;
  typeScriptSemanticContext: NonNullable<
    ProjectDependencyRequest['typeScriptSemanticContext']
  >;
}): ProjectDependencyCollection {
  options.request.caches?.typeScriptSemanticFactsCache.set(
    options.factsCacheKey,
    options.typeScriptSemanticContext,
  );
  registerNativeConfigContext(
    options.request,
    options.typeScriptSemanticContext,
  );
  const collection = createEmptyCollection();
  const request = {
    ...options.request,
    typeScriptSemanticContext: options.typeScriptSemanticContext,
  };
  for (const fileName of request.context.fileNames) {
    collectProjectDependencyFile({ collection, fileName, request });
  }
  collectSupportContributions(collection, request);
  deduplicateFailures(collection);
  return collection;
}

function cachedCollectionContext(options: {
  factsCacheKey: string;
  request: ProjectDependencyRequest;
}) {
  return (
    options.request.caches?.typeScriptSemanticFactsCache.get(
      options.factsCacheKey,
    ) ?? restoreCollectionContext(options.request)
  );
}
function collectUncachedProjectDependencies(options: {
  factsCacheKey: string;
  request: ProjectDependencyRequest;
}): ProjectDependencyCollection {
  if (options.request.context.semanticAuthority.family === 'vue') {
    return collectVueDependencies(options.request);
  }
  const cachedContext = cachedCollectionContext(options);
  if (cachedContext === undefined) {
    return collectProjectDependenciesWithNewContext(options);
  }
  return collectProjectDependenciesWithContext({
    ...options,
    typeScriptSemanticContext: cachedContext,
  });
}

export function collectProjectDependencies(
  input: ProjectDependencyRequest,
): ProjectDependencyCollection {
  const request = withDeclarationLoading(input);
  const projectSemanticIdentity = getProjectSemanticCacheIdentity(request);
  const cacheKey = JSON.stringify([
    projectSemanticIdentity,
    request.compilationObligationScope,
  ]);
  const cached = getCachedCollection({ cacheKey, request });
  if (cached !== undefined) return cached;
  const semanticRequest = {
    ...request,
    projectSemanticCacheIdentity: projectSemanticIdentity,
  };
  const factsCacheKey = projectDependencyFactsKey(semanticRequest);
  const collection = collectUncachedProjectDependencies({
    factsCacheKey,
    request: semanticRequest,
  });
  collection.declarationEvidence = collectDeclarationCompilationEvidence(
    collection,
    semanticRequest,
  );
  cacheCollection({
    cacheKey,
    collection,
    request: semanticRequest,
  });
  request.caches?.analysisCache?.finishProjectRecords(
    request.context.configPath,
  );
  return collection;
}

export function withDeclarationLoading(
  request: ProjectDependencyRequest,
): ProjectDependencyRequest {
  const identity = request.context.vueSemanticIdentity;
  const coverage =
    request.caches?.sourceConfigCoverage ??
    request.context.workspaceSourceBoundary.sourceConfigCoverage;
  if (identity === undefined || coverage === undefined) return request;
  const declarationLoading = {
    version: 1 as const,
    sourceConfig:
      identity.declarationLoading?.sourceConfig ??
      request.context.resolverConfigPath,
    purpose: 'graph' as const,
    coverage,
  };
  return {
    ...request,
    context: {
      ...request.context,
      vueSemanticIdentity: withVueDeclarationLoading(
        identity,
        declarationLoading,
      ),
    },
  };
}

export function isProjectDependencyCreatesSourceEdge(
  dependency:
    | ProjectDependency
    | Extract<ProjectDependencyObservation, { kind: 'unmapped-generated' }>,
): dependency is ProjectDependency {
  return 'provenance' in dependency;
}

function collectVueDependencies(
  request: ProjectDependencyRequest,
): ProjectDependencyCollection {
  // The compiler collection is synchronous and read-only. Each collection gets
  // fresh bindings. Content reads and independent later fences stay live.
  return new PathBindingReplay({ reuseLeafBindings: true }).run(() => {
    const collection = createEmptyCollection();
    const identity = request.context.vueSemanticIdentity;
    const graphRequest = {
      ...request,
      vueGraphFacts:
        identity !== undefined &&
        request.purpose === undefined &&
        request.runtimeSourceResolver === undefined
          ? request.importAnalysis.restoreVueGraphFacts?.(identity)
          : undefined,
    };
    for (const fileName of request.context.fileNames)
      collectProjectDependencyFile({
        collection,
        fileName,
        request: graphRequest,
      });
    collectSupportContributions(collection, graphRequest);
    if (
      identity !== undefined &&
      request.runtimeFileNames !== undefined &&
      request.caches?.subscriptionPlan?.products.includes('runtime-only')
    ) {
      request.importAnalysis.prewarmVueRuntimeQueries?.({
        identity,
        fileNames: request.runtimeFileNames,
      });
    }
    deduplicateFailures(collection);
    return collection;
  });
}
