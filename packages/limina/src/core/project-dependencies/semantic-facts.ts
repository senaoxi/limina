import { isNativeTypeScriptProjectInput } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import { createHash } from 'node:crypto';
import type ts from 'typescript';
import { configInputIdentity } from '../tsconfig/input-identity';
import {
  createTypeScriptDependencyContext,
  createTypeScriptProjectDependencyFactsIdentity,
  type TypeScriptSemanticDependencyContext,
  type TypeScriptSemanticProject,
} from '../typescript-semantic';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import type { NativeRuntimeModuleQuery } from '../typescript-semantic/runtime-module-queries';
import type { ProjectDependencyRequest } from './contracts';
import {
  getProjectSemanticCacheIdentity,
  getWorkspaceSourceBoundarySnapshotIdentity,
} from './identity';
import { retainLiveNativeRuntimeReceipts } from './native-runtime-receipts';

function normalizeProjectReference(reference: ts.ProjectReference) {
  return {
    circular: reference.circular === true,
    originalPath: reference.originalPath ?? null,
    path: normalizeAbsolutePath(reference.path),
    prepend: reference.prepend === true,
  };
}

function coverageBoundedContextKey(
  request: ProjectDependencyRequest,
): string | undefined {
  const { context } = request;
  const family = context.semanticAuthority.family;
  const coverage = context.workspaceSourceBoundary.sourceConfigCoverage;
  if (family === 'typescript' || coverage === undefined) return undefined;
  const caches = request.caches;
  const shouldCollectRuntimeSyntax =
    request.purpose === 'runtime-source' ||
    caches?.subscriptionPlan?.products.includes('runtime-only') === true;
  const canPersist =
    caches?.analysisCache !== undefined &&
    (context.virtualFiles?.size ?? 0) === 0 &&
    context.fileNames.some(isNativeTypeScriptProjectInput);
  const { fileNames, packageRootByFileName } = context;
  const syntaxFiles =
    !canPersist && shouldCollectRuntimeSyntax
      ? (
          request.runtimeFileNames ??
          (packageRootByFileName.size === 0
            ? fileNames
            : fileNames.filter((file) => packageRootByFileName.has(file)))
        ).map(normalizeAbsolutePath)
      : null;
  const payload = JSON.stringify({
    adapterVersion: 'coverage-bounded-native-reuse-v1',
    compilationObligationScope: request.compilationObligationScope ?? null,
    family,
    checker: context.analysisChecker ?? 'tsc',
    generation: context.generation,
    configPath: normalizeAbsolutePath(context.configPath),
    coverageConfigPath:
      context.sourceConfigPath === undefined
        ? null
        : normalizeAbsolutePath(context.sourceConfigPath),
    sourceConfigPath: normalizeAbsolutePath(context.resolverConfigPath),
    fileNames: context.fileNames
      .filter(isNativeTypeScriptProjectInput)
      .map(normalizeAbsolutePath),
    options: effectiveCompilerOptions(context.compilerOptions),
    projectReferences: context.references.map(normalizeProjectReference),
    virtualFiles: configInputIdentity(context.virtualFiles),
    coverage: nativeFingerprint(coverage),
    syntaxFiles,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function getReusableCoverageBoundedContext(
  request: ProjectDependencyRequest,
): TypeScriptSemanticDependencyContext | undefined {
  const caches = request.caches;
  if (caches === undefined) return undefined;
  const key = coverageBoundedContextKey(request);
  return key === undefined
    ? undefined
    : caches.coverageBoundedContexts?.get(key);
}

export function retainReusableCoverageBoundedContext(
  request: ProjectDependencyRequest,
  context: TypeScriptSemanticDependencyContext,
): void {
  const caches = request.caches;
  if (caches === undefined) return;
  const key = coverageBoundedContextKey(request);
  if (key === undefined) return;
  let table = caches.coverageBoundedContexts;
  if (table === undefined) {
    table = new Map();
    caches.coverageBoundedContexts = table;
  }
  table.set(key, context);
}

export function projectDependencyFactsKey(
  request: ProjectDependencyRequest,
): string {
  return JSON.stringify([
    getProjectSemanticCacheIdentity(request),
    createTypeScriptProjectDependencyFactsIdentity({
      compilationObligationScope: request.compilationObligationScope,
      analysisBinding: collectionBinding(request),
      configPath: request.context.configPath,
      coverageConfigPath: request.context.sourceConfigPath,
      sourceConfigPath: request.context.resolverConfigPath,
      fileNames: request.context.fileNames,
      options: request.context.compilerOptions,
      projectReferences: request.context.references,
      virtualFiles: request.context.virtualFiles,
      workspaceSourceBoundary: request.context.workspaceSourceBoundary,
    }),
  ]);
}

export function createCollectionContext(
  request: ProjectDependencyRequest,
  runtime?: {
    current?: TypeScriptSemanticDependencyContext;
    capture(query: NativeRuntimeModuleQuery): void;
  },
): ReturnType<typeof createTypeScriptDependencyContext> {
  const project = collectionProject(request);
  // Reopening a restored Program for a runtime-only import must issue its
  // compiler callbacks in the same scope as the borrowed compiler facts.
  const contexts = runtime?.current?.nativeEvidence?.contexts;
  if (
    contexts?.length === 1 &&
    contexts[0].inputs.compilationScope === 'generated-declaration-project-v1'
  )
    project.compilationObligationScope = 'generated-declaration-project-v1';
  const services = collectionServices(request);
  const canRetainLiveQueries =
    runtime === undefined &&
    services.collectFileDependencyFacts &&
    request.context.semanticAuthority.family === 'typescript' &&
    project.configPath === project.sourceConfigPath;
  let query: NativeRuntimeModuleQuery | undefined;
  let files = services.syntaxFileNames ?? project.fileNames;
  const context = createTypeScriptDependencyContext(project, {
    ...services,
    runtimeProgram: runtime && (runtime.current ? 'reopen' : 'initial'),
    captureRuntimeModuleQuery:
      runtime?.capture ??
      (canRetainLiveQueries
        ? (prepare, isObservedImporter) => {
            query = prepare;
            if (isObservedImporter !== undefined)
              files = files.filter(isObservedImporter);
          }
        : undefined),
  });
  if (query !== undefined)
    retainLiveNativeRuntimeReceipts({
      cache: services.analysisCache,
      context,
      files,
      project,
      query,
    });
  return context;
}

export function restoreCollectionContext(
  request: ProjectDependencyRequest,
): ProjectDependencyRequest['typeScriptSemanticContext'] {
  return persistentCollectionCache(request)?.restoreContext(
    collectionProject(request),
  );
}
function collectionBinding(request: ProjectDependencyRequest) {
  const { context } = request;
  const family = context.semanticAuthority.family;
  return {
    phase: 'locked' as const,
    checker: context.analysisChecker ?? 'tsc',
    ...((family === 'astro' || family === 'svelte') && {
      workspaceSourceBoundaryIdentity:
        getWorkspaceSourceBoundarySnapshotIdentity(
          context.workspaceSourceBoundary,
        ),
    }),
  };
}
export function collectionProject(
  request: ProjectDependencyRequest,
): TypeScriptSemanticProject {
  return {
    compilationObligationScope: request.compilationObligationScope,
    admissionMode: 'coverage-bounded' as const,
    analysisBinding: collectionBinding(request),
    configPath: request.context.configPath,
    coverageConfigPath: request.context.sourceConfigPath,
    sourceConfigPath: request.context.resolverConfigPath,
    fileNames: request.context.fileNames,
    options: request.context.compilerOptions,
    projectReferences: request.context.references,
    virtualFiles: request.context.virtualFiles,
    workspaceSourceBoundary: request.context.workspaceSourceBoundary,
  };
}

function collectionServices(request: ProjectDependencyRequest) {
  const caches = request.caches;
  const shouldCollectRuntimeSyntax =
    request.purpose === 'runtime-source' ||
    caches?.subscriptionPlan?.products.includes('runtime-only') === true;
  const { fileNames, packageRootByFileName } = request.context;
  let syntaxFileNames: readonly string[] | undefined;
  if (shouldCollectRuntimeSyntax)
    syntaxFileNames =
      request.runtimeFileNames ??
      (packageRootByFileName.size === 0
        ? fileNames
        : fileNames.filter((file) => packageRootByFileName.has(file)));
  return {
    analysisCache: persistentCollectionCache(request),
    collectFileDependencyFacts: shouldCollectRuntimeSyntax,
    syntaxFileNames,
    metrics: caches?.metrics,
  };
}

function persistentCollectionCache(request: ProjectDependencyRequest) {
  const cache = request.caches?.analysisCache;
  return cache === undefined ? cache : eligibleCollection(cache, request);
}
function eligibleCollection(
  cache: NonNullable<
    NonNullable<ProjectDependencyRequest['caches']>['analysisCache']
  >,
  request: ProjectDependencyRequest,
) {
  return canPersistCollection(cache, request)
    ? cache
    : coldCollection(cache, request.context.semanticAuthority.family);
}
function canPersistCollection(
  cache: NonNullable<
    NonNullable<ProjectDependencyRequest['caches']>['analysisCache']
  >,
  request: ProjectDependencyRequest,
): boolean {
  const family = request.context.semanticAuthority.family;
  if (family === 'vue')
    return cache.vue.expect(request.context.vueSemanticIdentity);
  // Native context capture filters component roots. Each framework still
  // collects its own mappings, declaration observations and generated inputs.
  return (
    family === 'typescript' ||
    ((request.context.virtualFiles?.size ?? 0) === 0 &&
      request.context.fileNames.some(isNativeTypeScriptProjectInput))
  );
}
function coldCollection(
  cache: NonNullable<
    NonNullable<ProjectDependencyRequest['caches']>['analysisCache']
  >,
  family: string,
): undefined {
  cache.fallback(family);
}
