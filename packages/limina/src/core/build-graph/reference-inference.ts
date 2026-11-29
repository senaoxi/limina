import type { ResolvedLiminaInputs } from '#config/runner';
import {
  createProjectDependencyCaches,
  type ProjectDependencyCaches,
  withProjectDependencyReplay,
} from '../project-dependencies/runner';
import { createWorkspaceSourceBoundary } from '../typescript-semantic';
import { withVueDeclarationLoading } from '../vue-semantic/loading-identity';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import { createDeclarationContextPolicy } from './declaration-context-policy';
import { compareDependencyEdges } from './dependency-edge-order';
import { FileOwnerLookup } from './file-owner-lookup';
import { processFrameworkSourceReferences } from './framework-reference-inference';
import { addImplicitProjectReferences } from './implicit-references';
import { resolveBuildGraphImportAnalysis } from './import-analysis-context';
import { createDtsProjectsBySourcePath } from './project-indexes';
import {
  processProjectReferenceImports,
  type ReferenceImportContext,
} from './reference-imports';
import type { SvelteConsumerView } from './svelte-consumer-view';
import type {
  DependencyAnalysisResult,
  GeneratedDependencyEdge,
  GovernedSourceUnit,
  InferredProjectReferenceCollection,
  PrepareGeneratedTsconfigGraphOptions,
  SourceProject,
} from './types';

function addImplicitReferences(options: {
  config: ResolvedLiminaInputs;
  localDtsProjectsBySourcePath: Map<string, SourceProject[]>;
  problems: string[];
  projects: readonly SourceProject[];
}): void {
  for (const project of options.projects) {
    addImplicitProjectReferences({
      config: options.config,
      localDtsProjectsBySourcePath: options.localDtsProjectsBySourcePath,
      problems: options.problems,
      project,
    });
  }
}

function processReferenceImports(options: {
  context: ReferenceImportContext;
  governedSources: readonly GovernedSourceUnit[];
  projects: readonly SourceProject[];
}): void {
  const sourcesByConfigPath = new Map(
    options.governedSources.map((source) => [source.configPath, source]),
  );
  for (const project of options.projects) {
    processProjectReferenceImports({
      context: options.context,
      project,
      source: sourcesByConfigPath.get(project.configPath),
    });
  }
}

export function createReferenceInference(options: {
  svelteConsumerView?: SvelteConsumerView;
  activatedRegions: WorkspaceRegionPathIndex;
  config: ResolvedLiminaInputs;
  importAnalysisContext?: PrepareGeneratedTsconfigGraphOptions['importAnalysisContext'];
  ownerGovernedSources: readonly GovernedSourceUnit[];
  ownerProjects: readonly SourceProject[];
  projectDependencyCaches?: ProjectDependencyCaches;
}) {
  const { ownerGovernedSources, ownerProjects } = options;
  const fileOwnerLookup = new FileOwnerLookup(
    ownerGovernedSources.map((unit) => ({
      configPath: unit.configPath,
      fileNames: unit.ownedFileNames,
    })),
  );
  const dtsProjectsBySourcePath = createDtsProjectsBySourcePath(ownerProjects);
  const buildCheckerByConfigPath = new Map(
    ownerGovernedSources.map((unit) => [
      unit.configPath,
      unit.primaryCheckerName,
    ]),
  );
  const workspaceFileNames = [
    ...ownerProjects.flatMap((project) => project.fileNames),
    ...ownerGovernedSources.flatMap((source) => source.ownedFileNames),
  ];

  return function inferCheckerReferences({
    governedSources,
    primaryProjects,
    projects,
  }: {
    governedSources: readonly GovernedSourceUnit[];
    primaryProjects: readonly SourceProject[];
    projects: readonly SourceProject[];
  }): InferredProjectReferenceCollection {
    const problems: string[] = [];
    const analysis: DependencyAnalysisResult = {
      complete: true,
      facts: [],
      diagnostics: [],
    };
    const dependencyEdgesByKey = new Map<string, GeneratedDependencyEdge>();
    addImplicitReferences({
      config: options.config,
      localDtsProjectsBySourcePath: createDtsProjectsBySourcePath(projects),
      problems,
      projects,
    });
    const caches =
      options.projectDependencyCaches ?? createProjectDependencyCaches();
    const contextProjects = new Set([
      ...ownerProjects,
      ...projects,
      ...ownerGovernedSources,
      ...governedSources,
    ]);
    if (caches.sourceConfigCoverage !== undefined)
      for (const project of contextProjects) {
        const identity = project.context.vueSemanticIdentity;
        if (identity === undefined) continue;
        project.context = {
          ...project.context,
          vueSemanticIdentity: withVueDeclarationLoading(identity, {
            version: 1,
            sourceConfig: project.configPath,
            purpose: 'graph',
            coverage: caches.sourceConfigCoverage,
          }),
        };
      }
    if (caches.sourceConfigCoverage)
      caches.declarationContextPolicy ??= createDeclarationContextPolicy({
        config: options.config,
        coverage: caches.sourceConfigCoverage,
        units: contextProjects.values().map((project) => project.configPath),
        inRegion: (path) =>
          options.activatedRegions.isInsideActivatedRegion(path),
      });
    const context: ReferenceImportContext = {
      svelteConsumerView: options.svelteConsumerView,
      analysis,
      activatedRegions: options.activatedRegions,
      config: options.config,
      dtsProjectsBySourcePath,
      fileOwnerLookup,
      importAnalysis: resolveBuildGraphImportAnalysis(options),
      projectDependencyCaches: caches,
      problems,
      dependencyEdgesByKey,
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        workspaceFileNames,
        {
          membership: fileOwnerLookup,
          isWorkspaceFile: (file) =>
            options.activatedRegions.findPackageForPath(file) !== null,
        },
        caches.sourceConfigCoverage,
      ),
    };
    withProjectDependencyReplay(caches, () => {
      processReferenceImports({ context, governedSources, projects });
      context.analysis = undefined;
      processFrameworkSourceReferences({
        buildCheckerByConfigPath,
        context,
        governedSources,
        primaryProjectsByConfigPath: new Map(
          primaryProjects.map((project) => [project.configPath, project]),
        ),
      });
    });
    return {
      analysis,
      problems,
      dependencyEdges: dependencyEdgesByKey
        .values()
        .toArray()
        .sort(compareDependencyEdges),
    };
  };
}
