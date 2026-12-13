import type { AnalysisProviderSet } from '#core';
import { readAnalysisInput } from '#utils/analysis-input';
import { normalizeAbsolutePath } from '#utils/path';
import { lstatSync, readFileSync } from 'node:fs';
import type ts from 'typescript';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import type {
  CheckerSelectionResolution,
  GeneratedTsconfigGraphResult,
  GovernedSourceUnit,
} from '../build-graph/types';
import type { ImportAnalysisContext } from '../import-analysis/runner';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type { ProjectInfo } from '../import-graph/project-types';
import { createAutoProjectSemanticContext } from '../project-dependencies/context';
import type {
  ProjectDependency,
  ProjectDependencyCaches,
  ProjectDependencyCollection,
  ProjectDependencyRequest,
  ProjectSemanticContext,
} from '../project-dependencies/contracts';
import { collectionReferenceInputs } from '../project-dependencies/declaration-projection';
import { hasSharedNativeContextForScope } from '../project-dependencies/provider';
import { compilerFileKey } from '../typescript-semantic/compiler-coverage';
import { qualifiedNativeDependencyTarget } from '../typescript-semantic/native-fact-qualification';
import type { CoreFactSession } from './session';

const JSON_PROJECTION_GAP = 'json-emission-requires-output-projection-proof';

function isUnwritten(path: string): boolean {
  try {
    return !readAnalysisInput(
      path,
      () => lstatSync(path, { throwIfNoEntry: false }) !== undefined,
      'file',
    );
  } catch {
    return false;
  }
}

function areSameFileLists(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (file, index) =>
        normalizeAbsolutePath(file) === normalizeAbsolutePath(right[index]!),
    )
  );
}

export class GeneratedLeafProjectionIndex {
  readonly #admitted: boolean;
  readonly #generatedGraph: GeneratedTsconfigGraphResult;
  readonly #projectsByPath: Map<string, ProjectInfo>;
  readonly #checkerByDtsPath: Map<string, string>;
  readonly #uniqueProjectByResolverPath: Map<string, string | null>;
  readonly #verifiedConfigs = new Map<string, boolean>();
  readonly #newConfigs = new Map<string, string>();
  readonly #transitiveReferences = new Map<
    string,
    ReadonlySet<string> | null
  >();
  readonly #fileKeysByProject = new Map<string, ReadonlySet<string>>();

  constructor(
    generatedGraph: GeneratedTsconfigGraphResult,
    projects: readonly ProjectInfo[],
    providers: Pick<AnalysisProviderSet, 'artifactNamespace' | 'facts'>,
  ) {
    const { artifactPlan, dependencyAnalysis } = generatedGraph;
    this.#admitted =
      dependencyAnalysis?.declarationValidation?.state === 'admitted';
    this.#generatedGraph = generatedGraph;
    const capabilities = providers.facts.getSubscriptionPlan()?.capabilities;
    if (
      this.#admitted &&
      capabilities?.length === 1 &&
      capabilities[0] === 'graph:check' &&
      dependencyAnalysis?.complete &&
      dependencyAnalysis.referenceValidation?.state === 'admitted' &&
      dependencyAnalysis.outcome?.buildAdmission.state === 'admitted' &&
      artifactPlan.generationToken ===
        providers.artifactNamespace.generationToken &&
      artifactPlan.baseOwnedPaths.length === 0 &&
      isUnwritten(generatedGraph.manifestPath)
    ) {
      for (const change of artifactPlan.changes) {
        if (
          change.status === 'create' &&
          change.artifact.kind === 'generated-config' &&
          typeof change.artifact.content === 'string'
        )
          this.#newConfigs.set(change.artifact.path, change.artifact.content);
      }
    }
    this.#projectsByPath = new Map(
      projects.map((project) => [project.configPath, project]),
    );
    this.#checkerByDtsPath = new Map();
    for (const [checkerName, dtsToSource] of generatedGraph.dtsToSource) {
      for (const dtsPath of dtsToSource.keys()) {
        this.#checkerByDtsPath.set(dtsPath, checkerName);
      }
    }
    this.#uniqueProjectByResolverPath = new Map();
    for (const project of projects) {
      const key = project.resolverConfigPath;
      if (this.#uniqueProjectByResolverPath.has(key)) {
        this.#uniqueProjectByResolverPath.set(key, null);
      } else {
        this.#uniqueProjectByResolverPath.set(key, project.configPath);
      }
    }
  }

  #isUnwrittenLeaf(project: ProjectInfo, unit: GovernedSourceUnit): boolean {
    const planned = this.#newConfigs.get(project.configPath);
    const parsed = project.options.configFile as
      | ts.TsConfigSourceFile
      | undefined;
    return (
      planned !== undefined &&
      project.references.size === 0 &&
      project.resolverProjectReferences.length === 0 &&
      unit.declarationReferences.size === 0 &&
      this.#isCompositeDeclarationProject(project) &&
      parsed?.fileName === project.configPath &&
      parsed.text === planned &&
      this.#generatedGraph.generatedFiles.get(project.configPath) === planned &&
      isUnwritten(project.configPath)
    );
  }

  #isVerifiedGeneratedConfig(configPath: string): boolean {
    const cached = this.#verifiedConfigs.get(configPath);
    if (cached !== undefined) return cached;
    const expected = this.#generatedGraph.generatedFiles.get(configPath);
    if (expected === undefined) {
      this.#verifiedConfigs.set(configPath, false);
      return false;
    }
    let isMatching: boolean;
    try {
      const actual = readAnalysisInput(configPath, () =>
        readFileSync(configPath, 'utf8'),
      );
      isMatching = actual === expected;
    } catch {
      isMatching = false;
    }
    this.#verifiedConfigs.set(configPath, isMatching);
    return isMatching;
  }

  #isCompositeDeclarationProject(project: ProjectInfo): boolean {
    return (
      project.options.composite === true &&
      project.options.declaration !== false &&
      project.options.noEmit !== true
    );
  }

  #getVerifiedTransitiveReferences(
    project: ProjectInfo,
  ): ReadonlySet<string> | undefined {
    const cached = this.#transitiveReferences.get(project.configPath);
    if (cached !== undefined) return cached ?? undefined;
    const visited = new Set<string>();
    const queue = [...project.references];
    while (queue.length > 0) {
      const referencePath = queue.pop()!;
      if (visited.has(referencePath)) continue;
      const target = this.#projectsByPath.get(referencePath);
      if (
        target === undefined ||
        (target.virtualFiles?.size ?? 0) !== 0 ||
        !this.#isVerifiedGeneratedConfig(referencePath) ||
        !this.#isCompositeDeclarationProject(target)
      ) {
        this.#transitiveReferences.set(project.configPath, null);
        return undefined;
      }
      visited.add(referencePath);
      for (const nested of target.references) {
        if (!visited.has(nested)) queue.push(nested);
      }
    }
    this.#transitiveReferences.set(project.configPath, visited);
    return visited;
  }

  #hasProjectFile(configPath: string, filePath: string): boolean {
    let keys = this.#fileKeysByProject.get(configPath);
    if (keys === undefined) {
      const project = this.#projectsByPath.get(configPath);
      keys = new Set(
        project === undefined ? [] : project.fileNames.map(compilerFileKey),
      );
      this.#fileKeysByProject.set(configPath, keys);
    }
    return keys.has(compilerFileKey(filePath));
  }

  #mappedNativeTarget(importingProjectPath: string, target: string): string {
    const checkerName = this.#checkerByDtsPath.get(importingProjectPath);
    if (checkerName !== undefined) {
      const sameChecker = this.#generatedGraph.sourceToDts
        .get(checkerName)
        ?.get(target);
      if (sameChecker !== undefined) return sameChecker;
    }
    const owner =
      this.#generatedGraph.ownershipPlan.typeConfigs.get(target)?.finalOwner;
    if (owner !== undefined) {
      const ownerTarget = this.#generatedGraph.sourceToDts
        .get(owner)
        ?.get(target);
      if (ownerTarget !== undefined) return ownerTarget;
    }
    return this.#uniqueProjectByResolverPath.get(target) ?? target;
  }

  get isAdmitted(): boolean {
    return this.#admitted;
  }

  prepareSourceReuse(options: {
    declarationContext: ProjectSemanticContext;
    facts: CoreFactSession;
    importAnalysis: ImportAnalysisContext;
    managedOutputLookup: ManagedOutputDeclarationLookup;
    ownership:
      | Pick<CheckerSelectionResolution, 'frozenProjectsByConfigPath'>
      | undefined;
    project: ProjectInfo;
    projectDependencies: ProjectDependencyCaches;
    unit: GovernedSourceUnit | undefined;
  }):
    | {
        readonly sourceRequest: Omit<ProjectDependencyRequest, 'caches'>;
        readonly transitiveReferences: ReadonlySet<string>;
      }
    | undefined {
    const {
      declarationContext,
      facts,
      importAnalysis,
      managedOutputLookup,
      ownership,
      project,
      projectDependencies,
      unit,
    } = options;
    if (
      ownership === undefined ||
      unit === undefined ||
      !this.#admitted ||
      unit.executionConfig !== undefined ||
      unit.semanticAuthority.family !== 'typescript' ||
      declarationContext.semanticAuthority.family !== 'typescript' ||
      unit.semanticAuthority.source !==
        declarationContext.semanticAuthority.source ||
      !('dtsConfigPath' in unit.buildProjection) ||
      unit.buildProjection.dtsConfigPath !== project.configPath ||
      unit.configPath !== project.resolverConfigPath ||
      (project.virtualFiles?.size ?? 0) !== 0 ||
      (!this.#isUnwrittenLeaf(project, unit) &&
        !this.#isVerifiedGeneratedConfig(project.configPath))
    )
      return undefined;
    const transitiveReferences = this.#getVerifiedTransitiveReferences(project);
    if (transitiveReferences === undefined) return undefined;
    const frozen = ownership.frozenProjectsByConfigPath.get(unit.configPath);
    if (frozen === undefined || (frozen.project.virtualFiles?.size ?? 0) !== 0)
      return undefined;
    if (
      projectDependencies.lockedWorkspaceSourceBoundary === undefined &&
      !facts.hasWorkspaceSourceBoundary()
    )
      return undefined;
    const sourceContext = createAutoProjectSemanticContext({
      authority: unit.semanticAuthority,
      project: frozen.project,
      workspaceSourceBoundary: facts.getLockedWorkspaceSourceBoundary(),
    });
    if (
      !areSameFileLists(sourceContext.fileNames, declarationContext.fileNames)
    )
      return undefined;
    const sourceRequest = {
      compilationObligationScope: 'generated-declaration-project-v1' as const,
      context: sourceContext,
      importAnalysis,
      managedOutputLookup,
    };
    return hasSharedNativeContextForScope(projectDependencies, sourceRequest)
      ? { sourceRequest, transitiveReferences }
      : undefined;
  }

  projectSourceDeclaration(options: {
    project: ProjectInfo;
    sourceDeclaration: ProjectDependencyCollection;
    transitiveReferences: ReadonlySet<string>;
  }): ProjectDependencyCollection | undefined {
    const { project, sourceDeclaration, transitiveReferences } = options;
    if (
      sourceDeclaration.failures.length > 0 ||
      sourceDeclaration.nativeEvidence?.run !== 'completed'
    )
      return undefined;
    let hasChanged = false;
    const projectedDependencies: ProjectDependency[] = [];
    for (const dependency of sourceDeclaration.dependencies) {
      const evidence = dependency.nativeFact?.nativeEvidence;
      if (evidence === undefined) return undefined;
      const obligation = evidence.obligation;
      if (obligation === null || obligation.existence.state === 'absent') {
        projectedDependencies.push(dependency);
        continue;
      }
      if (obligation.existence.state === 'unknown') {
        if (
          obligation.existence.gapIds.length === 1 &&
          obligation.existence.gapIds[0] === JSON_PROJECTION_GAP
        ) {
          projectedDependencies.push(dependency);
          continue;
        }
        return undefined;
      }
      if (obligation.targetConfigId === null) {
        if (evidence.coverage?.state === 'ambiguous') return undefined;
        projectedDependencies.push(dependency);
        continue;
      }
      const summary = summarizeCompilationObligation(obligation);
      if (summary !== 'required' && summary !== 'already-satisfied')
        return undefined;
      const target = qualifiedNativeDependencyTarget(evidence);
      if (target === null) return undefined;
      const mappedTarget = this.#mappedNativeTarget(project.configPath, target);
      if (transitiveReferences.has(mappedTarget)) {
        if (!this.#hasProjectFile(mappedTarget, dependency.resolvedFilePath))
          return undefined;
        if (dependency.referenceRequirement === null) {
          projectedDependencies.push(dependency);
        } else {
          projectedDependencies.push({
            ...dependency,
            referenceRequirement: null,
          });
          hasChanged = true;
        }
      } else {
        if (summary === 'already-satisfied') return undefined;
        projectedDependencies.push(dependency);
      }
    }
    if (!hasChanged) return sourceDeclaration;
    const projected: ProjectDependencyCollection = {
      ...sourceDeclaration,
      dependencies: projectedDependencies,
    };
    collectionReferenceInputs(projected);
    return projected;
  }
}
