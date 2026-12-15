import { normalizeAbsolutePath } from '#utils/path';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { PathBindingReplay } from '../analysis-cache/directory-fingerprint';
import { currentEvidenceSpool } from '../analysis-cache/evidence-scope';
import { analysisHash, nativeContextId } from '../analysis-cache/identity';
import { hasQualifiedNativeContext } from '../analysis-cache/restored-context';
import { ArchivedNativeSnapshot } from '../build-graph/native-analysis-payload';
import { collectDeclarationCompilationEvidence } from '../declaration-governance/evidence';
import { managedOutputLookupIdentity } from '../import-graph/managed-output-provider';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { NativeDependencyContext } from '../typescript-semantic/native-dependency-context';
import { withVueDeclarationLoading } from '../vue-semantic/loading-identity';
import {
  cloneProjectDependencyCollection,
  getProjectSemanticCacheIdentity,
  isProjectedNativeRequest,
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
import {
  collectProjectDependencyFile,
  prewarmSvelteProjectFiles,
} from './preparation';
import { PrivateNativeContext } from './private-native-context';
import { projectVueDependencies } from './resident-collection';
import {
  collectionProject,
  createCollectionContext,
  getReusableCoverageBoundedContext,
  projectDependencyFactsKey,
  restoreCollectionContext,
  retainReusableCoverageBoundedContext,
} from './semantic-facts';
import { collectSupportContributions } from './support-contributions';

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
  if (caches?.analysisCache !== undefined) return undefined;
  const cached = caches?.projectDependencyCache.get(options.cacheKey);
  return cached === undefined
    ? undefined
    : cloneProjectDependencyCollection(cached);
}

function cacheCollection(options: {
  cacheKey: string;
  collection: ProjectDependencyCollection;
  request: ProjectDependencyRequest;
  skipObservationRetention?: boolean;
}): void {
  if (!options.skipObservationRetention) {
    retainNativeObservation(
      options.request.caches,
      options.collection.nativeEvidence,
    );
  }
  collectionReferenceInputs(options.collection);
  if (
    managedOutputLookupIdentity(options.request.managedOutputLookup) ===
    undefined
  )
    return;
  const caches = options.request.caches;
  if (
    caches === undefined ||
    caches.analysisCache !== undefined ||
    isProjectedNativeRequest(options.request)
  )
    return;
  caches.projectDependencyCache.set(
    options.cacheKey,
    cloneProjectDependencyCollection(options.collection),
  );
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

const scopedBorrowedContexts = new AsyncLocalStorage<{
  readonly caches: ProjectDependencyCaches;
  readonly byKey: Map<
    string,
    NonNullable<ProjectDependencyRequest['typeScriptSemanticContext']>
  >;
}>();

export async function withScopedBorrowedNativeContexts<T>(
  caches: ProjectDependencyCaches,
  operation: () => Promise<T> | T,
): Promise<T> {
  return scopedBorrowedContexts.run({ caches, byKey: new Map() }, operation);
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
  const configKey = nativeConfigContextKey(request.context);
  const memo = request.caches?.nativeContextsByConfig?.get(configKey);
  if (memo === undefined) return undefined;
  if (memo.kind === 'live') return { context: memo.context, isArchived: false };
  const scope = scopedBorrowedContexts.getStore();
  const borrowKey =
    scope !== undefined && scope.caches === request.caches
      ? JSON.stringify([
          configKey,
          memo.kind === 'archived'
            ? (memo.binding.compilationObligationScope ?? null)
            : 'private',
        ])
      : undefined;
  if (borrowKey !== undefined) {
    const existing = scope!.byKey.get(borrowKey);
    if (existing !== undefined) return { context: existing, isArchived: true };
  }
  // Borrow the proof under the compilation scope that produced it.
  const context =
    memo.kind === 'private'
      ? memo.reader.borrow()
      : request.caches?.analysisCache?.borrowCurrentContext(
          collectionProject({
            ...request,
            compilationObligationScope: memo.binding.compilationObligationScope,
          }),
          memo.binding,
        );
  if (context === undefined) return undefined;
  bindNativeRuntimeReceiptMemo(context, memo.runtimeReceipts);
  if (borrowKey !== undefined) scope!.byKey.set(borrowKey, context);
  return { context, isArchived: true };
}

function hasMatchingSharedContextScope(
  memo: NonNullable<
    NonNullable<ProjectDependencyRequest['caches']>['nativeContextsByConfig']
  > extends Map<string, infer V>
    ? V
    : never,
  scope: ProjectDependencyRequest['compilationObligationScope'],
): boolean {
  if (memo.kind === 'live') return memo.compilationObligationScope === scope;
  return memo.kind === 'archived'
    ? memo.binding.compilationObligationScope === scope
    : scope === 'generated-declaration-project-v1';
}

export function hasSharedNativeContextForScope(
  caches: ProjectDependencyRequest['caches'],
  request: Pick<
    ProjectDependencyRequest,
    'compilationObligationScope' | 'context'
  >,
): boolean {
  if (request.context.semanticAuthority.family !== 'typescript') return false;
  const memo = caches?.nativeContextsByConfig?.get(
    nativeConfigContextKey(request.context),
  );
  return (
    memo !== undefined &&
    hasMatchingSharedContextScope(memo, request.compilationObligationScope)
  );
}

function lookupSharedNativeContextForScope(
  request: ProjectDependencyRequest,
): ReturnType<typeof lookupSharedNativeContext> {
  if (request.context.semanticAuthority.family !== 'typescript')
    return undefined;
  const memo = request.caches?.nativeContextsByConfig?.get(
    nativeConfigContextKey(request.context),
  );
  return memo === undefined ||
    !hasMatchingSharedContextScope(memo, request.compilationObligationScope)
    ? undefined
    : lookupSharedNativeContext(request);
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
  if (
    previous?.kind === 'live' &&
    previous.context === context &&
    previous.compilationObligationScope === request.compilationObligationScope
  )
    return;
  contexts.set(key, {
    kind: 'live',
    context,
    binding: sourceArchiveBinding(request, context),
    compilationObligationScope: request.compilationObligationScope,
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

export function archiveNativeProjectContext(
  request: ProjectDependencyRequest,
  snapshot: NativeEvidenceSnapshot | undefined,
  sourceAliases?: readonly unknown[],
): ArchivedNativeSnapshot | undefined {
  const caches = request.caches;
  const contexts = caches?.nativeContextsByConfig;
  const { configPath, resolverConfigPath, semanticAuthority } = request.context;
  const proof = snapshot?.contexts[0];
  if (
    contexts === undefined ||
    snapshot === undefined ||
    caches === undefined ||
    semanticAuthority.family !== 'typescript' ||
    request.compilationObligationScope !== 'generated-declaration-project-v1' ||
    (configPath === resolverConfigPath) !== (sourceAliases !== undefined) ||
    proof?.inputs.config !== configPath ||
    proof.inputs.sourceConfig !== resolverConfigPath
  )
    return undefined;
  const key = nativeConfigContextKey(request.context);
  const memo = contexts.get(key);
  if (memo?.kind !== 'live' || memo.context.nativeEvidence !== snapshot)
    return undefined;
  if (caches.analysisCache === undefined) {
    const context = memo.context;
    if (
      currentEvidenceSpool() === undefined ||
      !(context instanceof NativeDependencyContext) ||
      !hasQualifiedNativeContext(context)
    )
      return undefined;
    let reader: PrivateNativeContext | undefined;
    const archive = caches.nativeObservations?.archive(snapshot, () => {
      if (
        sourceAliases === undefined ||
        caches.subscriptionPlan?.products.includes('runtime-only') === false
      )
        return ArchivedNativeSnapshot.capture(snapshot, sourceAliases ?? []);
      reader = PrivateNativeContext.capture(context, sourceAliases);
      return reader?.archive;
    });
    if (!archive) return undefined;
    caches.typeScriptSemanticFactsCache.delete(
      projectDependencyFactsKey(request),
    );
    if (reader)
      contexts.set(key, {
        kind: 'private',
        reader,
        runtimeReceipts: nativeRuntimeReceiptMemo(context),
      });
    else contexts.delete(key);
    return archive;
  }
  const binding = qualifiedArchiveBinding(request, memo.context);
  if (
    binding === undefined ||
    !caches.analysisCache.hasArchivedContext(
      binding.recordId,
      binding.evidenceContextId,
    )
  )
    return undefined;
  const analysisCache = caches.analysisCache;
  const archive = caches.nativeObservations?.archive(snapshot, () =>
    analysisCache.archiveNativeSnapshot(binding, snapshot, sourceAliases),
  );
  if (sourceAliases !== undefined && archive === undefined) return undefined;
  const factsKey = projectDependencyFactsKey(request);
  if (caches.typeScriptSemanticFactsCache.get(factsKey) === memo.context)
    caches.typeScriptSemanticFactsCache.delete(factsKey);
  contexts.set(key, {
    kind: 'archived',
    binding,
    runtimeReceipts: nativeRuntimeReceiptMemo(memo.context),
  });
  return archive;
}

function collectProjectDependenciesWithNewContext(options: {
  factsCacheKey: string;
  request: ProjectDependencyRequest;
}): ProjectDependencyCollection {
  const run = (): ProjectDependencyCollection => {
    const collection = createEmptyCollection();
    const typeScriptSemanticContext = createCollectionContext(options.request);
    const semanticRequest = {
      ...options.request,
      typeScriptSemanticContext,
    };
    try {
      prewarmSvelteProjectFiles(
        semanticRequest,
        options.request.context.fileNames,
      );
      for (const fileName of options.request.context.fileNames) {
        collectProjectDependencyFile({
          collection,
          fileName,
          request: semanticRequest,
        });
      }
      collectSupportContributions(collection, semanticRequest);
      prewarmAstroProjectIfActive(semanticRequest, collection);
      options.request.caches?.typeScriptSemanticFactsCache.set(
        options.factsCacheKey,
        typeScriptSemanticContext,
      );
      retainReusableCoverageBoundedContext(
        options.request,
        typeScriptSemanticContext,
      );
      registerNativeConfigContext(options.request, typeScriptSemanticContext);
    } finally {
      typeScriptSemanticContext.dispose();
    }
    deduplicateFailures(collection);
    return collection;
  };
  return options.request.context.semanticAuthority.family === 'typescript'
    ? run()
    : new PathBindingReplay({ reuseLeafBindings: true }).run(run);
}

function collectProjectDependenciesWithContext(options: {
  request: ProjectDependencyRequest;
  factsCacheKey: string;
  retainContext?: boolean;
  typeScriptSemanticContext: NonNullable<
    ProjectDependencyRequest['typeScriptSemanticContext']
  >;
}): ProjectDependencyCollection {
  const run = (): ProjectDependencyCollection => {
    if (options.retainContext !== false) {
      options.request.caches?.typeScriptSemanticFactsCache.set(
        options.factsCacheKey,
        options.typeScriptSemanticContext,
      );
      retainReusableCoverageBoundedContext(
        options.request,
        options.typeScriptSemanticContext,
      );
      registerNativeConfigContext(
        options.request,
        options.typeScriptSemanticContext,
      );
    }
    const collection = createEmptyCollection();
    const request = {
      ...options.request,
      typeScriptSemanticContext: options.typeScriptSemanticContext,
    };
    prewarmSvelteProjectFiles(request, request.context.fileNames);
    for (const fileName of request.context.fileNames) {
      collectProjectDependencyFile({ collection, fileName, request });
    }
    collectSupportContributions(collection, request);
    prewarmAstroProjectIfActive(request, collection);
    deduplicateFailures(collection);
    return collection;
  };
  return options.request.context.semanticAuthority.family === 'typescript'
    ? run()
    : new PathBindingReplay({ reuseLeafBindings: true }).run(run);
}

function cachedCollectionContext(options: {
  factsCacheKey: string;
  request: ProjectDependencyRequest;
}):
  | {
      context: NonNullable<
        ProjectDependencyRequest['typeScriptSemanticContext']
      >;
      isArchived: boolean;
    }
  | undefined {
  const live = options.request.caches?.typeScriptSemanticFactsCache.get(
    options.factsCacheKey,
  );
  if (live !== undefined) return { context: live, isArchived: false };
  const shared = lookupSharedNativeContextForScope(options.request);
  if (shared !== undefined) return shared;
  const restored =
    getReusableCoverageBoundedContext(options.request) ??
    restoreCollectionContext(options.request);
  return restored === undefined
    ? undefined
    : { context: restored, isArchived: false };
}
function collectUncachedProjectDependencies(options: {
  factsCacheKey: string;
  request: ProjectDependencyRequest;
}): { collection: ProjectDependencyCollection; isBorrowedArchived: boolean } {
  if (options.request.context.semanticAuthority.family === 'vue') {
    return {
      collection: collectVueDependencies(options.request),
      isBorrowedArchived: false,
    };
  }
  const cachedContext = cachedCollectionContext(options);
  if (cachedContext === undefined) {
    return {
      collection: collectProjectDependenciesWithNewContext(options),
      isBorrowedArchived: false,
    };
  }
  return {
    collection: collectProjectDependenciesWithContext({
      ...options,
      retainContext: !cachedContext.isArchived,
      typeScriptSemanticContext: cachedContext.context,
    }),
    isBorrowedArchived: cachedContext.isArchived,
  };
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
  const { collection, isBorrowedArchived } = collectUncachedProjectDependencies(
    {
      factsCacheKey,
      request: semanticRequest,
    },
  );
  collection.declarationEvidence = collectDeclarationCompilationEvidence(
    collection,
    semanticRequest,
  );
  cacheCollection({
    cacheKey,
    collection,
    request: semanticRequest,
    skipObservationRetention: isBorrowedArchived,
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
    const collection = projectVueDependencies(graphRequest, () => {
      const result = createEmptyCollection();
      for (const fileName of request.context.fileNames)
        collectProjectDependencyFile({
          collection: result,
          fileName,
          request: graphRequest,
        });
      collectSupportContributions(result, graphRequest);
      deduplicateFailures(result);
      return result;
    });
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
    return collection;
  });
}

function prewarmAstroProjectIfActive(
  request: ProjectDependencyRequest,
  collection: ProjectDependencyCollection,
): void {
  const project = request.context.astroSemanticProject;
  if (project === undefined || request.purpose === 'runtime-source') return;
  const dependencyTargets = collection.dependencies.map(
    (dependency) => dependency.resolvedFilePath,
  );
  const runtimeFileNames =
    request.runtimeFileNames !== undefined &&
    request.caches?.subscriptionPlan?.products.includes('runtime-only')
      ? request.runtimeFileNames
      : undefined;
  const roots = new Set(request.context.fileNames);
  const supportRecords =
    runtimeFileNames === undefined
      ? undefined
      : collection.declarationClosure?.records.filter(
          (record) => !roots.has(record.filePath),
        );
  if (
    runtimeFileNames === undefined &&
    dependencyTargets.length === 0 &&
    (supportRecords === undefined || supportRecords.length === 0)
  )
    return;
  request.importAnalysis.prewarmAstroRuntimeQueries?.({
    dependencyTargets,
    fileNames: runtimeFileNames,
    managedOutputLookup: request.managedOutputLookup,
    project,
    supportInputBoundary: request.context.workspaceSourceBoundary,
    supportRecords,
  });
}
