import { analysisHash } from '#utils/analysis-hash';
import { canProject } from '../analysis-cache/resident-projection';
import { getAstroSourceProject } from '../astro-semantic/project';
import type { ProjectDependencyRequest } from '../project-dependencies/contracts';
import { getProjectSemanticCacheIdentity } from '../project-dependencies/identity';
import { withDeclarationLoading } from '../project-dependencies/provider';
import { projectDependencyFactsKey } from '../project-dependencies/semantic-facts';
import { createSvelteSourceProject } from '../svelte-semantic/project';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import type { LockedProjectOptions } from './checker-ownership-locked-facts';
import { sourceProjectToolchain } from './framework-source-authority';

// This is the part of a locked request that survives disposal. The compiler,
// workspace lookup, Vue subscription and package map always come from this run.
export interface LockedProjectState {
  readonly definition: string;
  readonly boundary: string;
  readonly roots: readonly string[];
  readonly runtimeRoots?: readonly string[];
  readonly handoffKey?: string;
  readonly semanticKey: string;
  readonly nativeKey?: string;
  readonly vueId?: string;
  readonly sveltePackage?: string;
  readonly astroSeed?: string;
}

export interface LockedProjectSlot {
  readonly key: string;
  readonly definition: string;
}

// The schedule keeps both flags. Its prior ordering and dirty candidates
// belong to the consuming subscription.
export function lockedProjectSubscriptionKey(
  plan: LockedProjectOptions['caches']['subscriptionPlan'],
): readonly [boolean, boolean] {
  return [
    plan?.products.includes('runtime-only') === true,
    plan?.products.includes('graph') !== false,
  ];
}

export function lockedProjectSlot(
  options: LockedProjectOptions,
): LockedProjectSlot | undefined {
  const { project, caches, state, workspaceSourceBoundary } = options;
  const analysis = caches.analysisCache;
  if (!canProject(analysis) || project.virtualFiles?.size) return undefined;
  // A runtime row contains declaration reference indexes even when Source
  // produced it. Graph can project the indexes lazily when it binds the
  // restored row. Proof and preparation omit runtime evidence.
  const [runtime, graph] = lockedProjectSubscriptionKey(
    caches.subscriptionPlan,
  );
  const canShareRuntime =
    runtime &&
    (state.semanticAuthority.family === 'typescript' ||
      state.semanticAuthority.family === 'vue');
  const key = analysisHash([
    'locked',
    analysis.identity,
    analysis.configVersion,
    project.configPath,
    project.analysisGeneration,
    runtime,
    graph || canShareRuntime,
  ]);
  // Check the current discovery result before using normalized roots or memo
  // keys. File contents and non-root lookups have separate compiler proofs.
  const definition = analysisHash([
    state.semanticAuthority,
    project.context.checkerPresets,
    project.context.extensions,
    project.context.vueSemanticIdentity?.id,
    project.configClosure,
    effectiveCompilerOptions(project.options),
    project.references,
    project.svelteOptions,
    project.fileNames,
    project.packageRootDir,
    [...project.packageRootByFileName],
    sourceProjectToolchain(project),
    state.semanticAuthority.family === 'typescript' &&
    workspaceSourceBoundary.sourceConfigCoverage &&
    workspaceSourceBoundary.sourceConfigCoverage === caches.sourceConfigCoverage
      ? null
      : [
          caches.sourceConfigCoverage?.inputVersion,
          workspaceSourceBoundary.identity,
        ],
  ]);
  return { key, definition };
}

export function captureLockedState(
  definition: string,
  request: ProjectDependencyRequest,
  handoffKey?: string,
): LockedProjectState {
  const { context } = request;
  return {
    definition,
    boundary: context.workspaceSourceBoundary.identity,
    roots: context.fileNames,
    runtimeRoots: request.runtimeFileNames,
    handoffKey,
    semanticKey: getProjectSemanticCacheIdentity(request),
    nativeKey:
      context.semanticAuthority.family === 'typescript'
        ? projectDependencyFactsKey(request)
        : undefined,
    vueId: context.vueSemanticIdentity?.id,
    sveltePackage: context.svelteSemanticProject?.packageIdentity,
    astroSeed: context.astroSemanticProject?.seed.id,
  };
}

// Rebind live authorities to the immutable root lists. Never retain adapters,
// compiler options with a SourceFile, path lookups or a previous read receipt.
export function bindLockedState(
  options: LockedProjectOptions,
  state: LockedProjectState,
): ProjectDependencyRequest | undefined {
  const { project, caches, importAnalysis, workspaceSourceBoundary } = options;
  const { semanticAuthority } = options.state;
  const request = withDeclarationLoading({
    caches,
    importAnalysis,
    compilationObligationScope: 'generated-declaration-project-v1',
    projectSemanticCacheIdentity:
      state.boundary === workspaceSourceBoundary.identity
        ? state.semanticKey
        : undefined,
    residentOwner: 'locked-project',
    runtimeFileNames: state.runtimeRoots,
    context: {
      generation: project.analysisGeneration,
      compilerOptions: project.options,
      analysisChecker: project.context.checkerPresets.join(':'),
      fileNames: state.roots,
      configPath: project.configPath,
      sourceConfigPath: project.configPath,
      resolverConfigPath: project.configPath,
      packageRootByFileName: project.packageRootByFileName,
      packageRootDir: project.packageRootDir,
      extensions: project.context.extensions,
      references: project.references,
      semanticAuthority,
      workspaceSourceBoundary,
      vueSemanticIdentity: project.context.vueSemanticIdentity,
      astroSemanticProject:
        semanticAuthority.family === 'astro'
          ? getAstroSourceProject(project, project.packageRootDir)
          : undefined,
      svelteSemanticProject:
        semanticAuthority.family === 'svelte'
          ? createSvelteSourceProject({
              source: project,
              packageRootDir: project.packageRootDir,
            })
          : undefined,
    },
  });
  const { context } = request;
  if (
    context.vueSemanticIdentity?.id !== state.vueId ||
    context.astroSemanticProject?.seed.id !== state.astroSeed ||
    context.svelteSemanticProject?.packageIdentity !== state.sveltePackage
  )
    return undefined;
  if (request.projectSemanticCacheIdentity !== undefined) return request;
  return {
    ...request,
    projectSemanticCacheIdentity: getProjectSemanticCacheIdentity(request),
  };
}
