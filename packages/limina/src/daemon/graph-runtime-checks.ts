import { analysisHash } from '#utils/analysis-hash';
import type { ProjectBatch } from '../core/analysis-cache/project-batch';
import { canProject } from '../core/analysis-cache/resident-projection';
import {
  hasCurrentFrameworkWork,
  sourceCompletenessSeal,
} from '../core/build-graph/source-completeness-seal';
import type { GovernedSourceUnit } from '../core/build-graph/types';
import { isDeclarationFile } from '../core/import-graph/declaration-classifier';
import type { ProjectDependencyCollection } from '../core/project-dependencies/contracts';
import { isTypeScriptSemanticSource } from '../core/project-dependencies/source-evidence';
import { packageScopeVersion } from '../governance/digests';
import type { GraphRuntimeChecks } from '../graph-check/runtime-dependency-governance';
import type { ComputedSnapshot } from './compute-service';
import type { BatchAttempt } from './prewarm';

interface RuntimeCheckProof {
  readonly row: symbol;
  readonly version: string;
}

export type RuntimeCheckProofs = ReadonlyMap<string, RuntimeCheckProof>;

function runtimeScope(snapshot: ComputedSnapshot): string | undefined {
  const { graph, preflight } = snapshot;
  const cache = preflight.getAnalysisCache()?.cache;
  const boundary =
    preflight.providers.projectDependencies.lockedWorkspaceSourceBoundary;
  const coverage = boundary?.sourceConfigCoverage;
  const analysis = graph.dependencyAnalysis;
  const outcome = analysis?.outcome;
  const seal = analysis && sourceCompletenessSeal(analysis);
  if (
    !boundary ||
    !coverage ||
    !seal ||
    !canProject(cache) ||
    cache.hasIncompleteNativeCollection ||
    preflight.isUsingCustomProviders ||
    snapshot.usedCallerEnvironment ||
    graph.producerBuildReceipt ||
    coverage.universe.discovery !== 'closed' ||
    coverage.inputVersion !== graph.sourceConfigCoverage?.inputVersion ||
    seal.coverageVersion !== coverage.inputVersion ||
    !hasCurrentFrameworkWork(seal) ||
    outcome?.execution !== 'completed' ||
    outcome.traversal !== 'complete-within-boundary' ||
    outcome.graphTransaction.state !== 'completed' ||
    outcome.governance.state !== 'compliant' ||
    analysis?.declarationValidation?.state !== 'admitted' ||
    coverage.configurations.some(
      (config) =>
        config.state !== 'enumerated' ||
        !config.complete ||
        config.members.some(({ physical }) => physical.state !== 'verified'),
    )
  )
    return undefined;

  return analysisHash([
    cache.identity,
    cache.configVersion,
    cache.packageScopes,
    snapshot.capabilities,
    packageScopeVersion(snapshot.workspaceContext),
    snapshot.workspacePackages,
    snapshot.packageOwners,
    boundary.identity,
    seal.toolchain,
  ]);
}

export function hasOnlyImplementationEdits(
  changes: BatchAttempt['changes'],
): boolean {
  return (
    changes.contentOnly &&
    !changes.overflow &&
    !changes.directories?.length &&
    changes.files.length > 0 &&
    changes.files.every(
      (file) => isTypeScriptSemanticSource(file) && !isDeclarationFile(file),
    )
  );
}

function hasLockedRuntimeCoverage(
  unit: GovernedSourceUnit,
  runtime: ProjectDependencyCollection,
): boolean {
  return (
    unit.semanticAuthority.family === 'vue' ||
    (unit.semanticAuthority.family === 'typescript' &&
      runtime.dependencies.every(
        (row) => row.evidence.checker.kind === 'native',
      ) &&
      runtime.observations.every(
        (row) => row.evidence.checker.kind === 'native',
      ))
  );
}

export function prepareGraphRuntimeChecks(
  snapshot: ComputedSnapshot,
  batch: ProjectBatch,
  previous?: RuntimeCheckProofs,
): GraphRuntimeChecks & { readonly approved?: RuntimeCheckProofs } {
  const { governedSources } = snapshot.graph;
  let scope: string | null | undefined;
  let approved: Map<string, RuntimeCheckProof> | undefined;
  const proof = (unit: GovernedSourceUnit): RuntimeCheckProof | undefined => {
    const { configPath, semanticAuthority } = unit;
    const row = batch.lockedRow(configPath);
    if (
      !row ||
      unit.executionConfig ||
      (semanticAuthority.family !== 'typescript' &&
        semanticAuthority.family !== 'vue') ||
      governedSources.get(unit.primaryCheckerName)?.get(configPath) !== unit ||
      governedSources
        .entries()
        .some(
          ([checker, units]) =>
            checker !== unit.primaryCheckerName && units.has(configPath),
        )
    )
      return undefined;
    if (scope === undefined) scope = runtimeScope(snapshot) ?? null;
    if (!scope) return undefined;
    const version = analysisHash([
      scope,
      unit.primaryCheckerName,
      semanticAuthority,
      unit.ownedFileNames,
      unit.declarationFileNames,
    ]);
    return { row, version };
  };
  return {
    get approved() {
      return approved;
    },
    reuse(unit) {
      const prior = previous?.get(unit.configPath);
      if (!prior || batch.requiresWork(unit.configPath)) return false;
      const current = proof(unit);
      if (current?.row !== prior.row || current.version !== prior.version)
        return false;
      (approved ??= new Map()).set(unit.configPath, current);
      return true;
    },
    remember(unit, runtime) {
      if (!hasLockedRuntimeCoverage(unit, runtime)) return;
      const current = proof(unit);
      if (current) (approved ??= new Map()).set(unit.configPath, current);
    },
  };
}
