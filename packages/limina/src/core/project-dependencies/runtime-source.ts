import { currentIncrementalTrace } from '../../application/analysis/incremental-trace';
import { PathBindingReplay } from '../analysis-cache/directory-fingerprint';
import type {
  ProjectDependencyCollection,
  ProjectDependencyRequest,
} from './contracts';
import { getProjectSemanticCacheIdentity } from './identity';
import {
  collectProjectDependencyFile,
  prewarmSvelteProjectFiles,
} from './preparation';
import {
  lookupSharedNativeContext,
  nativeConfigContextKey,
  registerNativeConfigContext,
  withDeclarationLoading,
} from './provider';
import { RuntimeSourceResolver } from './runtime-source-resolution';

function getSharedRuntimeResolver(
  input: ProjectDependencyRequest,
): RuntimeSourceResolver | undefined {
  if (input.context.semanticAuthority.family !== 'typescript') {
    return undefined;
  }
  const resolvers = input.caches?.runtimeSourceResolvers;
  const key = JSON.stringify([
    nativeConfigContextKey(input.context),
    input.context.extensions,
    input.runtimeFileNames,
  ]);
  const existing = resolvers?.get(key);
  if (existing !== undefined) return existing;
  const resolver = new RuntimeSourceResolver(input);
  resolvers?.set(key, resolver);
  return resolver;
}

type RuntimeRequest = Omit<
  ProjectDependencyRequest,
  | 'purpose'
  | 'compilationObligationScope'
  | 'typeScriptSemanticContext'
  | 'projectSemanticCacheIdentity'
  | 'runtimeSourceResolver'
  | 'runtimeWork'
>;

export function collectRuntimeProjectDependencies(
  input: RuntimeRequest,
): ProjectDependencyCollection {
  const trace = currentIncrementalTrace();
  const started = trace?.now();
  const collection: ProjectDependencyCollection = {
    dependencies: [],
    failures: [],
    observations: [],
  };
  if (!trace) return collectRuntime(input, collection);
  const work = {
    fileSlots: 0,
    preparationHits: 0,
    preparationMisses: 0,
    directEvidence: 0,
  };
  let result: ProjectDependencyCollection | undefined;
  try {
    result = collectRuntime(input, collection, work);
    return result;
  } finally {
    trace.emit({
      kind: 'runtime-collection',
      config: trace.path(input.context.configPath),
      hit: false,
      ...work,
      dependencies: collection.dependencies.length,
      outcome: result?.failures.length === 0 ? 'completed' : 'failed',
      durationUs: trace.elapsed(started),
    });
  }
}

function collectRuntime(
  input: RuntimeRequest,
  collection: ProjectDependencyCollection,
  runtimeWork?: ProjectDependencyRequest['runtimeWork'],
): ProjectDependencyCollection {
  const shared = lookupSharedNativeContext(input);
  const runtimeFileNames = input.runtimeFileNames ?? input.context.fileNames;
  const request = withDeclarationLoading({
    ...input,
    purpose: 'runtime-source',
    runtimeFileNames,
  });
  const resolver = getSharedRuntimeResolver(request);
  try {
    const native = resolver?.getNativeContext(shared?.context);
    if (native !== undefined && shared === undefined)
      registerNativeConfigContext(request, native);
    const collectFiles = () => {
      const vueIdentity =
        request.context.semanticAuthority.family === 'vue'
          ? request.context.vueSemanticIdentity
          : undefined;
      const semanticRequest = {
        ...request,
        runtimeWork,
        typeScriptSemanticContext: native,
        runtimeSourceResolver: resolver,
        vueGraphFacts:
          vueIdentity === undefined
            ? undefined
            : request.importAnalysis.restoreVueGraphFacts?.(vueIdentity),
        projectSemanticCacheIdentity: getProjectSemanticCacheIdentity(request),
      };
      prewarmSvelteProjectFiles(semanticRequest, runtimeFileNames);
      for (const fileName of runtimeFileNames) {
        // Count the attempted prefix even when a collector aborts early.
        if (runtimeWork) runtimeWork.fileSlots++;
        collectProjectDependencyFile({
          collection,
          fileName,
          request: semanticRequest,
        });
      }
    };
    if (request.context.semanticAuthority.family === 'vue') {
      new PathBindingReplay({ reuseLeafBindings: true }).run(collectFiles);
    } else {
      collectFiles();
    }
  } finally {
    resolver?.releaseProgram();
    if (shared?.isArchived)
      resolver?.releaseNativeContext((context) => context === shared.context);
  }
  return {
    dependencies: collection.dependencies.map((dependency) => ({
      ...dependency,
      referenceRequirement: null,
    })),
    observations: collection.observations,
    failures: collection.failures,
    referenceInputs: [],
  };
}
