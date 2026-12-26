import type { VueProjectSemanticIdentity } from '#checkers';
import { isDeepStrictEqual } from 'node:util';
import type { DeclarationContextReceipt } from '../../domain/analysis/declaration-context';
import { readAnalysisRecord } from '../analysis-cache/analysis-record-origin';
import type {
  DeclarationCandidateRecord,
  ModuleProjectionRecord,
} from '../analysis-cache/contracts';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { analysisHash } from '../analysis-cache/identity';
import { readModuleProjection } from '../analysis-cache/module-projection-records';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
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
  readonly restored?: {
    readonly projection?: ModuleProjectionRecord;
    readonly candidate?: DeclarationCandidateRecord;
  };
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

type FrameworkDigest = Pick<
  ReferenceGraphFacts,
  'dependencies' | 'observations' | 'failures'
> & { readonly digest: string };

const frameworkDigestCache = new WeakMap<
  ReferenceGraphFacts,
  FrameworkDigest
>();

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

export function copyProducerHandoff(
  handoff: ProducerHandoffContext | undefined,
  producer: NativeAnalysisCache,
  consumer: NativeAnalysisCache,
): ProducerHandoffContext | undefined {
  if (
    !consumer.previous ||
    producer.previous?.header.revision !== consumer.previous.header.revision
  )
    return undefined;

  const copies = new Map<EpochInputs, EpochInputs>();
  function copy(reads: EpochInputs): EpochInputs {
    const existing = copies.get(reads);
    if (existing) return existing;
    const result = new EpochInputs(consumer.inputs);
    result.append(reads);
    result.compact();
    copies.set(reads, result);
    return result;
  }
  const lockedProjects = new Map<string, ProducerLockedProjectHandoff>();
  const projects = handoff?.lockedProjects ?? [];
  for (const [config, entry] of projects) {
    if (!entry.vueIdentity) continue;
    lockedProjects.set(config, {
      ...entry,
      reads: copy(entry.reads),
      vueIdentity: undefined,
      vueExecutionInputs:
        entry.vueExecutionInputs && copy(entry.vueExecutionInputs),
    });
  }
  const declarationProofs = new Map<string, ProducerDeclarationTargetProof>();
  const candidates = producer.declarationCandidates.snapshotRecords();
  const proofs = handoff?.declarationProofs ?? [];
  for (const [id, proof] of proofs) {
    const current = readModuleProjection(producer.moduleProjections, id);
    const observed = candidates[id];
    const projection =
      current && readAnalysisRecord(consumer.previous.moduleProjections, id);
    const candidate =
      observed &&
      consumer.declarationCandidates.readPrevious(id, observed.sourceConfig);
    if (
      !isDeepStrictEqual(current, projection) ||
      !isDeepStrictEqual(observed, candidate)
    )
      return undefined;
    declarationProofs.set(id, {
      ...proof,
      restored: current || observed ? { projection, candidate } : undefined,
      reads: proof.reads && copy(proof.reads),
      vueExecutionInputs:
        proof.vueExecutionInputs && copy(proof.vueExecutionInputs),
      moduleProjection: proof.moduleProjection && {
        reads: copy(proof.moduleProjection.reads),
        stagedFiles: proof.moduleProjection.stagedFiles,
      },
    });
  }
  if (
    Object.keys(producer.moduleProjections).some(
      (id) => !declarationProofs.has(id),
    ) ||
    Object.keys(candidates).some((id) => !declarationProofs.has(id))
  )
    return undefined;
  return {
    canReuseVueLocked: handoff?.canReuseVueLocked ?? false,
    lockedProjects,
    declarationProofs,
  };
}

export function freezeHandoffCollection(
  collection: ReferenceGraphFacts,
): ReferenceGraphFacts {
  Object.freeze(collection.dependencies);
  Object.freeze(collection.observations);
  Object.freeze(collection.failures);
  return collection;
}

function frameworkCollectionDigest(collection: ReferenceGraphFacts): string {
  return analysisHash([
    collection.dependencies.map((row) => [
      row.importRecord,
      row.resolvedFilePath,
      row.evidence?.resolutionMode,
      row.evidence?.context.identity,
      row.evidence?.checker,
      row.referenceRequirement,
    ]),
    collection.observations.map((row) =>
      'evidence' in row
        ? [
            row.kind,
            row.evidence.context.identity,
            row.evidence.occurrence,
            row.evidence.checker,
          ]
        : [row.kind, row.importRecord],
    ),
    collection.failures.map(({ identity, stage, reason, importRecord }) => [
      identity,
      stage,
      reason,
      importRecord,
    ]),
  ]);
}

// The resident copy has detached and deeply frozen data. Compute its own
// digest at capture: a shallow handoff freeze alone cannot vouch for its rows.
// A request can then borrow only that digest for the identical three arrays.
export function inheritFrameworkDigest(
  source: ReferenceGraphFacts,
  target: ReferenceGraphFacts,
): void {
  const previous = frameworkDigestCache.get(source);
  if (previous === undefined) return;
  if (Object.isFrozen(target)) {
    cachedFrameworkCollectionDigest(target);
  } else if (Object.isFrozen(source)) {
    frameworkDigestCache.set(target, previous);
  }
}

export function cachedFrameworkCollectionDigest(
  collection: ReferenceGraphFacts,
): string {
  const { dependencies, observations, failures } = collection;
  const previous = frameworkDigestCache.get(collection);
  if (
    previous &&
    previous.dependencies === dependencies &&
    previous.observations === observations &&
    previous.failures === failures
  )
    return previous.digest;
  const digest = frameworkCollectionDigest(collection);
  if (
    Object.isFrozen(dependencies) &&
    Object.isFrozen(observations) &&
    Object.isFrozen(failures)
  )
    frameworkDigestCache.set(collection, {
      dependencies,
      observations,
      failures,
      digest,
    });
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
