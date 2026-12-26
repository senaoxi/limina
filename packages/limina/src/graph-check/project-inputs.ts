import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import {
  filterProjectInfoToActivatedRegion,
  type ProjectInfo,
} from '#core/import-graph/context';
import { compareCodeUnits } from '#utils/collections';
import {
  createManagedOutputDeclarationLookup,
  type ManagedOutputDeclarationLookup,
} from '../core/import-graph/managed-output-provider';
import { joinTaskReads } from '../core/promise';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { LiminaPreflightManager } from '../preflight';
import {
  alignProjectOwnedFilesWithGeneratedGraph,
  createGraphCheckManagedOutputProjectContexts,
} from './check-context';
import type { GraphFinding } from './findings';
import { createGeneratedProjectCheckerNamesByPath } from './generated-project-paths';

export interface GraphProjects {
  projects: ProjectInfo[];
  managedOutputLookup: ManagedOutputDeclarationLookup;
  projectCheckerNamesByPath: Map<string, string>;
}

export type GraphRoute = Awaited<
  ReturnType<LiminaPreflightManager['ensureSourceGraphProjectExtensions']>
>;

export function graphProjectPaths(route: GraphRoute): string[] {
  return route.projectExtensionsByPath.keys().toArray().sort(compareCodeUnits);
}

export async function collectGraphProjects(options: {
  config: ResolvedLiminaConfig;
  graphRoute: GraphRoute;
  generatedGraph: GeneratedTsconfigGraphResult;
  providers: LiminaPreflightManager['providers'];
  workspaceLookup: WorkspaceLookupIndex;
  findings?: GraphFinding[];
  hydrated: boolean;
}): Promise<GraphProjects> {
  const {
    config,
    graphRoute,
    generatedGraph,
    providers,
    workspaceLookup,
    findings,
  } = options;
  const projectPaths = graphProjectPaths(graphRoute);
  const parsed = await joinTaskReads(
    projectPaths.map((projectPath) =>
      providers.tsconfig.getProject(
        projectPath,
        graphRoute.projectContextsByPath.get(projectPath),
        options.hydrated ||
          generatedGraph.dependencyAnalysis?.referenceValidation?.state ===
            'denied'
          ? generatedGraph
          : undefined,
      ),
    ),
  );
  const projects = alignProjectOwnedFilesWithGeneratedGraph({
    generatedGraph,
    projects: parsed.map((project) =>
      filterProjectInfoToActivatedRegion(project, workspaceLookup),
    ),
  });
  const projectCheckerNamesByPath =
    createGeneratedProjectCheckerNamesByPath(generatedGraph);
  const managedOutputLookup = createManagedOutputDeclarationLookup(
    createGraphCheckManagedOutputProjectContexts({
      config,
      findings,
      projectCheckerNamesByPath,
      projects,
    }),
  );
  return { projects, projectCheckerNamesByPath, managedOutputLookup };
}
