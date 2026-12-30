import type { AnalysisProviderSet } from '#core';
import type { ImportRecord, ProjectInfo } from '#core/import-graph/context';
import { visitGraphProjectDependencies } from '../core/facts/graph-projects';
import { shouldInferDeclarationReferenceFromImportRecord } from '../core/import-graph/declaration-reference-evidence';
import type {
  ProjectDependency,
  ProjectDependencyCollection,
} from '../core/project-dependencies/contracts';
import { effectiveReferenceInputs } from '../core/project-dependencies/declaration-projection';
import { createImportRecordIdentity } from '../core/typescript-semantic/import-record';
import { qualifiedNativeDependencyTarget } from '../core/typescript-semantic/native-fact-qualification';
import type { GovernanceFactsResponse } from '../daemon/compute-snapshot';
import { graphFactDigest } from '../governance/graph-inputs';
import { restoreSerializedDependencyCollection } from '../preflight/daemon-bridge';
import { getPreferredGeneratedTargetProjectPath } from './generated-project-paths';
import type { GraphVerdicts } from './incremental';
import { recordNativeCoverageGovernance } from './native-coverage-governance';
import { resolveImportForReferenceExpectation } from './reference-import-resolution';
import {
  addExpectedReferenceForTarget,
  findExpectedReferenceTargetProjectPath,
} from './reference-target';
import type {
  ExpectedReferenceCollectionContext,
  ExpectedReferenceCollectionOptions,
  GraphImportResolution,
  PreparedReferenceExpectations,
} from './reference-types';
import { recordRuntimeDependencyGovernance } from './runtime-dependency-governance';

function createExpectedReferenceCollectionContext(
  options: ExpectedReferenceCollectionOptions,
): ExpectedReferenceCollectionContext {
  return {
    ...options,
    expectedReferencesByProjectPath: new Map(),
  };
}

function createResolvedTarget(options: {
  resolution: GraphImportResolution;
  targetProjectPath: string | null;
}): {
  resolution: GraphImportResolution;
  targetProjectPath: string;
} | null {
  if (!options.targetProjectPath) {
    return null;
  }

  return {
    resolution: options.resolution,
    targetProjectPath: options.targetProjectPath,
  };
}

function resolveExpectedTarget(options: {
  context: ExpectedReferenceCollectionContext;
  filePath: string;
  importRecord: ImportRecord;
  project: ProjectInfo;
  projectDependency: ProjectDependency;
  uniqueResolverTargets: ReadonlyMap<string, string | null>;
}): {
  resolution: GraphImportResolution;
  targetProjectPath: string;
} | null {
  if (!shouldInferDeclarationReferenceFromImportRecord(options.importRecord)) {
    return null;
  }

  const resolution = resolveImportForReferenceExpectation(options);
  if (!resolution) {
    return null;
  }

  return createResolvedTarget({
    resolution,
    targetProjectPath: referenceTarget(options, resolution),
  });
}

function referenceTarget(
  options: Parameters<typeof resolveExpectedTarget>[0],
  resolution: GraphImportResolution,
): string | null {
  const native = nativeEvidence(options.projectDependency);
  if (native === undefined)
    return findExpectedReferenceTargetProjectPath({
      context: options.context,
      importRecord: options.importRecord,
      project: options.project,
      resolution,
    });
  const target = qualifiedNativeDependencyTarget(native);
  return target === null ? null : mappedNativeTarget(options, target);
}

function mappedNativeTarget(
  options: Parameters<typeof resolveExpectedTarget>[0],
  target: string,
): string {
  return getPreferredGeneratedTargetProjectPath({
    generatedGraph: options.context.generatedGraph,
    importingProjectPath: options.project.configPath,
    targetProjectPath: projectedNativeTarget(
      options.context,
      target,
      options.uniqueResolverTargets,
    ),
  });
}

function nativeEvidence(dependency: ProjectDependency) {
  return dependency.nativeFact?.nativeEvidence;
}

function indexUniqueResolverTargets(
  projects: readonly ProjectInfo[],
): Map<string, string | null> {
  const byResolverConfigPath = new Map<string, string | null>();
  for (const project of projects) {
    const existing = byResolverConfigPath.get(project.resolverConfigPath);
    if (existing === undefined) {
      byResolverConfigPath.set(project.resolverConfigPath, project.configPath);
    } else if (existing !== null) {
      byResolverConfigPath.set(project.resolverConfigPath, null);
    }
  }
  return byResolverConfigPath;
}

function projectedNativeTarget(
  context: ExpectedReferenceCollectionContext,
  target: string,
  uniqueResolverTargets: ReadonlyMap<string, string | null>,
): string {
  const graph = context.generatedGraph;
  const owner = graph.ownershipPlan.typeConfigs.get(target)?.finalOwner;
  if (owner !== undefined) {
    return generatedNativeTarget(graph.sourceToDts.get(owner), target);
  }
  const uniqueTarget = uniqueResolverTargets.get(target);
  return uniqueTarget ?? target;
}

function generatedNativeTarget(
  mapping: ReadonlyMap<string, string> | undefined,
  target: string,
): string {
  return mapping?.get(target) ?? target;
}

function collectResolvedExpectedReference(options: {
  context: ExpectedReferenceCollectionContext;
  filePath: string;
  importRecord: ImportRecord;
  project: ProjectInfo;
  projectDependency: ProjectDependency;
  uniqueResolverTargets: ReadonlyMap<string, string | null>;
}): void {
  const target = resolveExpectedTarget(options);
  if (!target) {
    return;
  }

  addExpectedReferenceForTarget({
    context: options.context,
    importRecord: options.importRecord,
    project: options.project,
    resolution: target.resolution,
    targetProjectPath: target.targetProjectPath,
  });
}

function collectExpectedDependencies(
  context: ExpectedReferenceCollectionContext,
  project: ProjectInfo,
  collection: ProjectDependencyCollection,
  uniqueResolverTargets: ReadonlyMap<string, string | null>,
): void {
  const eligible = new Set<string>();
  for (const dependency of effectiveReferenceInputs(collection)) {
    eligible.add(createImportRecordIdentity(dependency.importRecord));
  }
  for (const projectDependency of collection.dependencies) {
    const { importRecord } = projectDependency;
    recordNativeCoverageGovernance({
      context,
      project,
      filePath: importRecord.filePath,
      importRecord,
      projectDependency,
    });
    const isEligible = eligible.has(createImportRecordIdentity(importRecord));
    collectResolvedExpectedReference({
      context,
      project,
      filePath: importRecord.filePath,
      importRecord,
      projectDependency: isEligible
        ? projectDependency
        : { ...projectDependency, referenceRequirement: null },
      uniqueResolverTargets,
    });
  }
}

export async function collectExpectedReferences(
  options: Omit<ExpectedReferenceCollectionOptions, 'findings'> & {
    readonly prefetchedFacts?: ReadonlyMap<
      string,
      GovernanceFactsResponse['graphFacts'][number]
    >;
    readonly incremental?: GraphVerdicts;
  },
  providers: AnalysisProviderSet,
): Promise<
  PreparedReferenceExpectations & {
    readonly findingsByProjectPath: ReadonlyMap<
      string,
      PreparedReferenceExpectations['findings']
    >;
  }
> {
  const context = createExpectedReferenceCollectionContext({
    ...options,
    findings: [],
  });
  const findingsByProjectPath = new Map<
    string,
    PreparedReferenceExpectations['findings']
  >();
  const targetProjects = options.projects;
  if (targetProjects.length === 0) {
    return {
      findings: [],
      findingsByProjectPath,
      result: { expected: context.expectedReferencesByProjectPath },
    };
  }
  const uniqueResolverTargets = indexUniqueResolverTargets(context.projects);
  let failure: { error: unknown } | undefined;
  const consumeProject = (
    project: ProjectInfo,
    declaration: Omit<ProjectDependencyCollection, 'nativeEvidence'>,
    runtime: ProjectDependencyCollection,
    digest?: string,
  ) => {
    if (
      failure !== undefined ||
      options.incremental?.reuse(
        project.configPath,
        digest ??
          graphFactDigest(context, project.configPath, declaration, runtime),
      )
    )
      return;
    const beforeCount = context.findings.length;
    try {
      recordRuntimeDependencyGovernance(context, project, runtime);
      collectExpectedDependencies(
        context,
        project,
        declaration,
        uniqueResolverTargets,
      );
      findingsByProjectPath.set(
        project.configPath,
        context.findings.slice(beforeCount),
      );
    } catch (error) {
      // Semantic preparation must finish before reporting a reference-check failure.
      failure = { error };
    }
  };
  if (options.prefetchedFacts === undefined) {
    await visitGraphProjectDependencies(
      {
        ...options,
        projects: targetProjects,
        providers,
        rootDir: options.config.rootDir,
      },
      ({ declaration, project, runtime }) => {
        consumeProject(project, declaration, runtime);
      },
    );
  } else {
    for (const project of targetProjects) {
      const entry = options.prefetchedFacts.get(project.configPath);
      if (entry === undefined) {
        failure ??= {
          error: new Error(
            `Missing daemon graph facts for project ${project.configPath}.`,
          ),
        };
        continue;
      }
      if ('matchedDigest' in entry) {
        if (
          !options.incremental?.reuse(project.configPath, entry.matchedDigest)
        ) {
          throw new Error('Unqualified daemon graph verdict.');
        }
        continue;
      }
      consumeProject(
        project,
        restoreSerializedDependencyCollection(entry.declaration),
        restoreSerializedDependencyCollection(entry.runtime),
        entry.digest,
      );
    }
  }
  return {
    findings: context.findings,
    findingsByProjectPath,
    result: failure ?? { expected: context.expectedReferencesByProjectPath },
  };
}
