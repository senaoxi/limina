import { analysisHash } from '#utils/analysis-hash';
import { canProject } from '../analysis-cache/resident-projection';
import type { ProjectDependencyRequest } from '../project-dependencies/contracts';
import {
  getProjectSemanticCacheIdentity,
  getWorkspaceSourceBoundarySnapshotIdentity,
} from '../project-dependencies/identity';
import { projectDependencyFactsKey } from '../project-dependencies/semantic-facts';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import type { LockedProjectOptions } from './checker-ownership-locked-facts';
import { sourceProjectToolchain } from './framework-source-authority';

// This is the part of a locked request that survives disposal. The compiler,
// workspace lookup, Vue subscription and package map always come from this run.
export interface LockedProjectState {
  readonly definition: string;
  readonly roots: readonly string[];
  readonly runtimeRoots?: readonly string[];
  readonly handoffKey: string;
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
export function lockedProjectSlot(
  options: LockedProjectOptions,
): LockedProjectSlot | undefined {
  const { project, caches, state, workspaceSourceBoundary } = options;
  const analysis = caches.analysisCache;
  if (!canProject(analysis) || project.virtualFiles?.size) return undefined;
  const key = analysisHash([
    'locked',
    analysis.identity,
    analysis.configVersion,
    project.configPath,
    project.analysisGeneration,
    caches.subscriptionPlan?.capabilities,
    caches.subscriptionPlan?.products,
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
    caches.sourceConfigCoverage?.inputVersion,
    getWorkspaceSourceBoundarySnapshotIdentity(workspaceSourceBoundary),
  ]);
  return { key, definition };
}

export function captureLockedState(
  definition: string,
  request: ProjectDependencyRequest,
  handoffKey: string,
): LockedProjectState {
  const { context } = request;
  return {
    definition,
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
