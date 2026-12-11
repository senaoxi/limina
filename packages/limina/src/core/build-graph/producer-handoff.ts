import type { VueProjectSemanticIdentity } from '#checkers';
import type { DeclarationContextReceipt } from '../../domain/analysis/declaration-context';
import type { EpochInputs } from '../analysis-cache/epoch-inputs';
import { analysisHash } from '../analysis-cache/identity';
import type { CacheDecisionReference } from '../analysis-cache/profile-decisions';
import type {
  ProjectDependencyCaches,
  ProjectSemanticContext,
} from '../project-dependencies/contracts';
import { getWorkspaceSourceBoundarySnapshotIdentity } from '../project-dependencies/identity';
import type { ReferenceGraphFacts } from '../project-dependencies/reference-facts';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import type { AutoScopeProject } from './auto-checker-types';
import type { PreparedTsconfigGraph } from './types';

export interface ProducerLockedProjectHandoff {
  readonly key: string;
  readonly collection: ReferenceGraphFacts;
  readonly reads: EpochInputs;
  readonly vueIdentity?: VueProjectSemanticIdentity;
  readonly vueExecutionInputs?: EpochInputs;
  readonly adoptionDecision?: CacheDecisionReference;
}

export interface ProducerDeclarationTargetProof {
  readonly signature: string;
  readonly requiresMappingReceipt: boolean;
  readonly requiresPluginObservation: boolean;
  readonly receipt?: DeclarationContextReceipt;
  readonly reads?: EpochInputs;
  readonly vueExecutionInputs?: EpochInputs;
  readonly observedStagedFiles?: ReadonlyMap<string, string | undefined>;
  readonly moduleProjection?: {
    readonly reads: EpochInputs;
    readonly stagedFiles: readonly string[];
  };
}

export interface ProducerHandoffContext {
  readonly lockedProjects: ReadonlyMap<string, ProducerLockedProjectHandoff>;
  readonly canReuseVueLocked: boolean;
  readonly declarationProofs: ReadonlyMap<
    string,
    ProducerDeclarationTargetProof
  >;
}

const capturedLockedHandoffs = new WeakMap<
  ProjectDependencyCaches,
  Map<string, ProducerLockedProjectHandoff>
>();

const activeHandoffs = new WeakMap<
  ProjectDependencyCaches,
  ProducerHandoffContext
>();

const capturedDeclarationProofs = new WeakMap<
  PreparedTsconfigGraph,
  ReadonlyMap<string, ProducerDeclarationTargetProof>
>();

const frameworkDigestCache = new WeakMap<ReferenceGraphFacts, string>();

export function recordProducerLockedHandoff(
  caches: ProjectDependencyCaches,
  configPath: string,
  entry: ProducerLockedProjectHandoff,
): void {
  let entries = capturedLockedHandoffs.get(caches);
  if (entries === undefined) {
    entries = new Map();
    capturedLockedHandoffs.set(caches, entries);
  }
  entries.set(configPath, entry);
}

export function readCapturedLockedHandoffs(
  caches: ProjectDependencyCaches,
): ReadonlyMap<string, ProducerLockedProjectHandoff> | undefined {
  return capturedLockedHandoffs.get(caches);
}

export function clearProducerLockedHandoffs(
  caches: ProjectDependencyCaches,
): void {
  capturedLockedHandoffs.delete(caches);
  activeHandoffs.delete(caches);
}

export function attachProducerHandoff(
  caches: ProjectDependencyCaches,
  handoff: ProducerHandoffContext,
): void {
  activeHandoffs.set(caches, handoff);
}

export function activeProducerHandoff(
  caches: ProjectDependencyCaches | undefined,
): ProducerHandoffContext | undefined {
  return caches === undefined ? undefined : activeHandoffs.get(caches);
}

export function recordProducerDeclarationProofs(
  graph: PreparedTsconfigGraph,
  proofs: ReadonlyMap<string, ProducerDeclarationTargetProof>,
): void {
  if (proofs.size > 0) capturedDeclarationProofs.set(graph, proofs);
}

export function readProducerDeclarationProofs(
  graph: PreparedTsconfigGraph,
): ReadonlyMap<string, ProducerDeclarationTargetProof> | undefined {
  return capturedDeclarationProofs.get(graph);
}

export function freezeHandoffCollection(
  collection: ReferenceGraphFacts,
): ReferenceGraphFacts {
  Object.freeze(collection.dependencies);
  Object.freeze(collection.observations);
  Object.freeze(collection.failures);
  return collection;
}

export function cachedFrameworkCollectionDigest(
  collection: ReferenceGraphFacts,
  compute: () => string,
): string {
  const isImmutable =
    Object.isFrozen(collection.dependencies) &&
    Object.isFrozen(collection.observations) &&
    Object.isFrozen(collection.failures);
  if (!isImmutable) return compute();
  let digest = frameworkDigestCache.get(collection);
  if (digest === undefined) {
    digest = compute();
    frameworkDigestCache.set(collection, digest);
  }
  return digest;
}

function vueIdentityHandoffSignature(
  identity: VueProjectSemanticIdentity | undefined,
): unknown {
  if (identity === undefined) return null;
  return {
    adapter: identity.toolchain.adapter,
    toolchainPaths: identity.toolchain.paths,
    versions: identity.toolchain.versions,
    configClosure: identity.configClosure,
    configPath: identity.configPath,
    extensions: identity.extensions,
    fileNames: identity.fileNames,
    options: effectiveCompilerOptions(identity.options),
    overlayFingerprint: identity.overlayFingerprint,
    projectReferences: identity.projectReferences ?? null,
    projectRootDir: identity.projectRootDir,
    vueOptions: identity.vueOptions,
  };
}

export function computeLockedHandoffKey(options: {
  context: ProjectSemanticContext;
  project: AutoScopeProject;
  coverageVersion: string | undefined;
  frameworkToolchain: string | undefined;
}): string {
  const { context, project, coverageVersion, frameworkToolchain } = options;
  return analysisHash({
    configPath: context.configPath,
    resolverConfigPath: context.resolverConfigPath,
    semanticAuthority: context.semanticAuthority,
    compilerOptions: effectiveCompilerOptions(context.compilerOptions),
    fileNames: context.fileNames,
    references: context.references,
    extensions: context.extensions,
    packageRootDir: context.packageRootDir,
    configClosure: project.configClosure,
    svelteOptions: project.svelteOptions ?? null,
    workspaceBoundary: getWorkspaceSourceBoundarySnapshotIdentity(
      context.workspaceSourceBoundary,
    ),
    coverageVersion: coverageVersion ?? null,
    frameworkToolchain: frameworkToolchain ?? null,
    vueIdentity: vueIdentityHandoffSignature(context.vueSemanticIdentity),
    compilationObligationScope: 'generated-declaration-project-v1',
  });
}
