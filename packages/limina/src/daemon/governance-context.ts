import { isDeclarationFile } from '../core/import-graph/declaration-classifier';
import type { ProjectInfo } from '../core/import-graph/project-types';
import { isTypeScriptSemanticSource } from '../core/project-dependencies/source-evidence';
import { effectiveCompilerOptions } from '../core/typescript-semantic/compiler-options';
import {
  computeWorkspaceDigest,
  graphTopologyInputs,
  hashGovernanceInput,
} from '../governance/digests';
import type { GraphFactContext } from '../governance/graph-inputs';
import type { ProjectBoundary } from '../governance/impact';
import type { ComputedSnapshot } from './compute-service';

export interface GovernanceProject extends ProjectBoundary {
  readonly project: ProjectInfo;
}

interface SnapshotContext {
  readonly workspace: string;
  readonly shared: string;
  readonly projects?: ReadonlyMap<string, string>;
}

const contexts = new WeakMap<ComputedSnapshot, SnapshotContext>();

export function snapshotWorkspaceDigest(snapshot: ComputedSnapshot): string {
  const context = contexts.get(snapshot);
  return context && snapshot.workspaceContext.extendedPackageScopes.length === 0
    ? context.workspace
    : computeWorkspaceDigest(snapshot);
}

function snapshotContext(snapshot: ComputedSnapshot): SnapshotContext {
  const { graph } = snapshot;
  // Both Source and Graph consume this snapshot. Keep the graph role and
  // subscription in the consumer key below, outside the shared input digest.
  const topology = { ...graphTopologyInputs(graph), purpose: undefined };
  const { sourceConfigCoverage: coverage, dependencyEdges } = graph;
  const workspace = computeWorkspaceDigest(snapshot);
  const fallback = () => ({
    workspace,
    shared: hashGovernanceInput([
      workspace,
      topology,
      dependencyEdges,
      coverage,
    ]),
  });
  if (
    !coverage ||
    coverage.universe.discovery !== 'closed' ||
    !graph.dependencyAnalysis?.complete ||
    graph.dependencyAnalysis.declarationValidation?.state !== 'admitted' ||
    graph.producerBuildReceipt
  )
    return fallback();
  const membership = new Map<string, string>();
  for (const config of coverage.configurations) {
    if (
      config.state !== 'enumerated' ||
      !config.complete ||
      config.members.some(({ physical }) => physical.state !== 'verified')
    )
      return fallback();
    membership.set(config.configId, config.evidenceId);
  }
  const { governedSummary, virtualInputs, typeInputProjections, ...shared } =
    topology;
  const units = Map.groupBy(governedSummary, ([, path]) => path);
  if (
    units.size !== membership.size ||
    units.keys().some((path) => !membership.has(path))
  )
    return fallback();
  for (const group of graph.governedSources.values())
    for (const unit of group.values())
      if (
        unit.semanticAuthority.family !== 'typescript' ||
        unit.executionConfig ||
        unit.frameworkCapabilities.length > 0
      )
        return fallback();
  const edges = Map.groupBy(dependencyEdges, (edge) => edge.fromConfigPath);
  const types = Map.groupBy(
    typeInputProjections ?? [],
    (entry) => entry.sourceConfig,
  );
  const projects = new Map<string, string>();
  const independent = new Map(virtualInputs);
  for (const [source, rows] of units) {
    const generated = rows.map(([checker]) => {
      const path = graph.sourceToDts.get(checker)?.get(source);
      if (path) independent.delete(path);
      return path && virtualInputs.get(path);
    });
    projects.set(
      source,
      hashGovernanceInput([
        membership.get(source),
        rows,
        generated,
        edges.get(source),
        types.get(source),
      ]),
    );
    edges.delete(source);
    types.delete(source);
  }
  const { scopeFingerprint, selectionEvidenceId, sourceConfigIds } =
    coverage.universe;
  return {
    workspace,
    shared: hashGovernanceInput([
      workspace,
      shared,
      scopeFingerprint,
      selectionEvidenceId,
      sourceConfigIds,
      independent,
      edges,
      types,
    ]),
    projects,
  };
}

export class GovernanceContext {
  readonly #graph?: GraphFactContext;
  readonly shared: string;
  readonly projects: Map<string, string> = new Map();
  readonly configs: Map<string, Set<string>> = new Map();
  readonly implementations: Set<string> = new Set();
  readonly members: Map<string, Set<string>> = new Map();
  constructor(
    snapshot: ComputedSnapshot,
    projects: readonly GovernanceProject[],
    isBackground: boolean,
    graph?: GraphFactContext,
  ) {
    this.#graph = graph;
    const context = contexts.get(snapshot) ?? snapshotContext(snapshot);
    if (
      !isBackground ||
      snapshot.workspaceContext.extendedPackageScopes.length === 0
    )
      contexts.set(snapshot, context);
    const owners = new Set(
      projects.map(({ project }) => project.resolverConfigPath),
    );
    const isComplete =
      context.projects &&
      owners.size === context.projects.size &&
      owners.values().every((path) => context.projects!.has(path));
    this.shared = hashGovernanceInput([
      context.shared,
      // Source is already gated by source:check. Both snapshot kinds supply
      // the same Source inputs, which still require project and read proofs.
      graph && [snapshot.graph.purpose, snapshot.capabilities],
      isComplete ? undefined : context.projects,
      projects.map(({ path, project }) => [path, project.resolverConfigPath]),
    ]);
    const closures =
      snapshot.preflight.getAnalysisCache()?.cache.configClosures;
    for (const { path, files, project } of projects) {
      const source = project.resolverConfigPath;
      const own = isComplete ? context.projects?.get(source) : undefined;
      this.projects.set(
        path,
        hashGovernanceInput([
          own,
          files,
          project.ownedFileNames,
          project.configClosure,
          project.checkerPresets,
          project.extensions,
          effectiveCompilerOptions(project.options),
          project.references,
          project.resolverProjectReferences,
          project.semanticAuthority,
        ]),
      );
      if (!own) continue;
      for (const config of [
        path,
        source,
        ...project.configClosure.map((entry) => entry.filePath),
        ...(closures?.get(source) ?? []),
      ]) {
        const subscribers = this.configs.get(config) ?? new Set<string>();
        subscribers.add(path);
        this.configs.set(config, subscribers);
      }
      for (const file of files) {
        const owners = this.members.get(file) ?? new Set<string>();
        owners.add(path);
        this.members.set(file, owners);
        if (isTypeScriptSemanticSource(file) && !isDeclarationFile(file))
          this.implementations.add(file);
      }
    }
  }

  bindings(path: string, targets: readonly string[]): string {
    const checker = this.#graph?.projectCheckerNamesByPath.get(path);
    return hashGovernanceInput(
      targets.map((file) => [
        this.members.get(file),
        this.#graph?.fileOwnerLookup.get(file),
        checker && isDeclarationFile(file)
          ? this.#graph?.managedOutputLookup.resolve(file, checker)
          : null,
      ]),
    );
  }
}
