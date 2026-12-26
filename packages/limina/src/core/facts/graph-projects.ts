import type { AnalysisProviderSet } from '#core';
import { setImmediate } from 'node:timers/promises';
import type { EpochInputs } from '../analysis-cache/epoch-inputs';
import { withProjectEvidence } from '../analysis-cache/evidence-scope';
import { FileOwnerLookup } from '../build-graph/file-owner-lookup';
import type { GeneratedTsconfigGraphResult } from '../build-graph/types';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type { ProjectInfo } from '../import-graph/project-types';
import { createParsedProjectSemanticContext } from '../project-dependencies/context';
import type { ProjectDependencyCollection } from '../project-dependencies/contracts';
import { createUnitByProjectPath } from '../project-dependencies/project-alignment';
import {
  archiveNativeProjectContext,
  withScopedBorrowedNativeContexts,
} from '../project-dependencies/provider';
import { createWorkspaceSourceBoundaryFromProjects } from '../typescript-semantic';
import type { WorkspaceLookupIndex } from '../workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import { GeneratedLeafProjectionIndex } from './generated-leaf-projection';
import { prepareRuntimeProjectFacts } from './governance';
import { planRuleSubscriptions } from './subscription';

interface PreparedGraphProjectDependencies {
  readonly declaration: Omit<ProjectDependencyCollection, 'nativeEvidence'>;
  readonly project: ProjectInfo;
  readonly runtime: ProjectDependencyCollection;
}

export type PreparedDependencyGraphProject =
  | ProjectDependencyCollection
  | string;

function requireGraphAuthority(project: ProjectInfo) {
  const authority = project.semanticAuthority;
  if (authority !== undefined) return authority;
  throw new Error(
    `Missing frozen semantic authority for graph-check project ${project.configPath}.`,
  );
}

function assertGraphCollection(collection: ProjectDependencyCollection): void {
  const failure = collection.failures[0];
  if (failure === undefined) return;
  throw new Error(
    `Graph-check semantic dependency collection failed at ${failure.stage}: ${failure.reason}`,
  );
}

export async function visitGraphProjectDependencies(
  options: {
    generatedGraph: GeneratedTsconfigGraphResult;
    managedOutputLookup: ManagedOutputDeclarationLookup;
    projects: readonly ProjectInfo[];
    targetPaths?: ReadonlySet<string>;
    projectInputs?: (projectPath: string) => EpochInputs;
    providers: AnalysisProviderSet;
    rootDir: string;
    workspaceLookup: WorkspaceLookupIndex;
  },
  visit: (dependencies: PreparedGraphProjectDependencies) => undefined,
): Promise<void> {
  const { generatedGraph, projects, providers, workspaceLookup } = options;
  if (options.targetPaths?.size === 0) return;
  const view = providers.facts.createSubscribedView(
    planRuleSubscriptions(['graph:reference-completeness']),
  );
  const unitByProjectPath = createUnitByProjectPath(generatedGraph);
  const workspaceSourceBoundary = createWorkspaceSourceBoundaryFromProjects(
    projects,
    {
      membership: new FileOwnerLookup(projects),
      isWorkspaceFile: (file) =>
        workspaceLookup.findOwnerForFile(file) !== null,
    },
    generatedGraph.sourceConfigCoverage,
  );
  const leafProjection = new GeneratedLeafProjectionIndex(
    generatedGraph,
    projects,
    providers,
  );
  const requiresOwnership =
    leafProjection.isAdmitted &&
    projects.some((project) => {
      const unit = unitByProjectPath.get(project.configPath);
      return (
        unit !== undefined &&
        unit.semanticAuthority.family === 'typescript' &&
        'dtsConfigPath' in unit.buildProjection &&
        unit.buildProjection.dtsConfigPath === project.configPath
      );
    });
  const ownership = requiresOwnership
    ? await providers.ownership.getOwnershipProjection()
    : undefined;
  async function visitProject(project: ProjectInfo): Promise<void> {
    const owner = workspaceLookup.findOwnerForFile(project.configPath);
    const packageRootDirectory = owner?.directory ?? options.rootDir;
    const unit = unitByProjectPath.get(project.configPath);
    const declarationContext = createParsedProjectSemanticContext({
      authority: requireGraphAuthority(project),
      packageRootDir: packageRootDirectory,
      project,
      workspaceSourceBoundary,
    });
    const declarationRequest = {
      compilationObligationScope: 'generated-declaration-project-v1' as const,
      context: declarationContext,
      importAnalysis: providers.imports.context,
      managedOutputLookup: options.managedOutputLookup,
    };
    const reusableSource = leafProjection.prepareSourceReuse({
      declarationContext,
      facts: providers.facts,
      importAnalysis: providers.imports.context,
      managedOutputLookup: options.managedOutputLookup,
      ownership,
      project,
      projectDependencies: providers.projectDependencies,
      unit,
    });
    let isReusedSource = false;
    let declaration: ProjectDependencyCollection | undefined;
    if (reusableSource !== undefined) {
      const sourceDeclaration =
        providers.facts.prepareSemanticProjectDependencies(
          reusableSource.sourceRequest,
        );
      declaration = leafProjection.projectSourceDeclaration({
        project,
        sourceDeclaration,
        transitiveReferences: reusableSource.transitiveReferences,
      });
      isReusedSource = declaration !== undefined;
    }
    declaration ??=
      providers.facts.prepareSemanticProjectDependencies(declarationRequest);
    assertGraphCollection(declaration);
    const runtime = await prepareRuntimeProjectFacts({
      view,
      packageRootDir: packageRootDirectory,
      project,
      providers,
      unit,
      workspaceSourceBoundary,
    });
    assertGraphCollection(runtime);
    const { nativeEvidence, ...declarationFacts } = declaration;
    try {
      visit({ declaration: declarationFacts, project, runtime });
    } finally {
      if (
        !isReusedSource &&
        unit !== undefined &&
        'dtsConfigPath' in unit.buildProjection &&
        unit.buildProjection.dtsConfigPath === project.configPath &&
        unit.configPath === project.resolverConfigPath
      ) {
        withProjectEvidence(providers.projectDependencies, () =>
          archiveNativeProjectContext(
            { ...declarationRequest, caches: providers.projectDependencies },
            nativeEvidence,
          ),
        );
      }
    }
  }
  const runProjects = async () => {
    // Ownership and declaration projection above always see the whole boundary.
    for (const project of projects) {
      if (options.targetPaths && !options.targetPaths.has(project.configPath))
        continue;
      try {
        const inputs = options.projectInputs?.(project.configPath);
        await withScopedBorrowedNativeContexts(
          providers.projectDependencies,
          () =>
            inputs
              ? inputs.run(() => visitProject(project))
              : visitProject(project),
        );
      } finally {
        // Yield between projects so WeakRefs release and parallel tasks stay responsive.
        await setImmediate();
      }
    }
  };
  const configReads = providers.projectDependencies.analysisCache?.configReads;
  await (configReads === undefined
    ? runProjects()
    : configReads.run(runProjects));
}

export async function* prepareDependencyGraphProjects(options: {
  generatedGraph: GeneratedTsconfigGraphResult;
  pathIndex: WorkspaceRegionPathIndex;
  projects: readonly ProjectInfo[];
  providers: AnalysisProviderSet;
  rootDir: string;
  workspaceLookup: WorkspaceLookupIndex;
}): AsyncGenerator<PreparedDependencyGraphProject, void> {
  const { pathIndex, projects, providers, workspaceLookup } = options;
  const view = providers.facts.createSubscribedView(
    planRuleSubscriptions(['dependency-graph:export']),
  );
  const unitByProjectPath = createUnitByProjectPath(options.generatedGraph);
  const workspaceSourceBoundary = createWorkspaceSourceBoundaryFromProjects(
    projects,
    {
      membership: new FileOwnerLookup(projects),
      isWorkspaceFile: (file) => pathIndex.findPackageForPath(file) !== null,
    },
  );
  for (const project of projects) {
    if (project.semanticAuthority === undefined) {
      yield `Missing frozen semantic authority for dependency graph project ${project.configPath}.`;
      continue;
    }
    const owner = workspaceLookup.findPackageForFile(project.configPath);
    yield await prepareRuntimeProjectFacts({
      view,
      packageRootDir: owner?.directory ?? options.rootDir,
      project,
      providers,
      unit: unitByProjectPath.get(project.configPath),
      workspaceSourceBoundary,
    });
    await setImmediate();
  }
}
