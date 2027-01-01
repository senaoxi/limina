import type {
  CheckerProjectConfigCache,
  CheckerProjectParseContext,
} from '#checkers';
import type { ResolvedLiminaInputs } from '#config/runner';
import type {
  GeneratedTsconfigGraphResult,
  SourceCheckGraph,
} from '#core/build-graph/runner';
import {
  filterProjectInfoToActivatedRegion,
  parseProject,
  type ProjectInfo,
} from '#core/import-graph/context';
import { collectSourceGraphProjectExtensions } from '#core/tsconfig/actions';
import { normalizeAbsolutePath } from '#utils/path';
import { alignProjectWithFrozenSemanticAuthority } from './project-dependencies/project-alignment';
import { mapPromise } from './promise';
import type { WorkspaceCore } from './workspace';
import type { WorkspaceLookupIndex } from './workspace/lookup';

export interface SourceGraphProjects {
  problems: string[];
  projects: ProjectInfo[];
}

interface TsconfigCoreOptions {
  config: ResolvedLiminaInputs;
  generatedGraphProvider: () => Promise<GeneratedTsconfigGraphResult>;
  projectConfigCache: CheckerProjectConfigCache;
  workspace?: WorkspaceCore;
}

export class TsconfigCore {
  readonly #config: ResolvedLiminaInputs;
  readonly #generatedGraphProvider: () => Promise<GeneratedTsconfigGraphResult>;
  readonly #projectConfigCache: CheckerProjectConfigCache;
  readonly #workspace: WorkspaceCore | undefined;
  #projectCache = new Map<string, Promise<ProjectInfo>>();
  #sourceGraphProjectsPromise: Promise<SourceGraphProjects> | undefined;

  constructor(options: TsconfigCoreOptions) {
    this.#config = options.config;
    this.#generatedGraphProvider = options.generatedGraphProvider;
    this.#projectConfigCache = options.projectConfigCache;
    this.#workspace = options.workspace;
  }

  async #getWorkspaceLookupIndex(): Promise<WorkspaceLookupIndex | null> {
    return this.#workspace ? this.#workspace.getLookupIndex() : null;
  }

  async getProject(
    configPath: string,
    contextOrExtensions?: CheckerProjectParseContext | string[],
    preparedGraph?: SourceCheckGraph,
  ): Promise<ProjectInfo> {
    const parse = (generatedGraph: SourceCheckGraph) =>
      alignProjectWithFrozenSemanticAuthority({
        generatedGraph,
        project: parseProject(
          this.#config,
          normalizeAbsolutePath(configPath),
          contextOrExtensions,
          generatedGraph.generatedFiles,
          this.#projectConfigCache,
        ),
      });
    // A caller with a prepared view already owns its graph. Keep this read
    // separate from the provider's own graph and its project memo.
    if (preparedGraph) return cloneProjectInfo(parse(preparedGraph));
    const cacheKey = createProjectCacheKey(configPath, contextOrExtensions);
    const projectPromise =
      this.#projectCache.get(cacheKey) ??
      mapPromise(this.#generatedGraphProvider(), parse);

    this.#projectCache.set(cacheKey, projectPromise);

    return cloneProjectInfo(await projectPromise);
  }

  async getSourceGraphProjects(): Promise<SourceGraphProjects> {
    this.#sourceGraphProjectsPromise ??= mapPromise(
      this.#generatedGraphProvider(),
      async (generatedGraph) => {
        const graphRoute = collectSourceGraphProjectExtensions(
          this.#config,
          generatedGraph,
        );
        const projectPaths = graphRoute.projectExtensionsByPath
          .keys()
          .toArray()
          .sort((left, right) => Number(left > right) - Number(left < right));
        const workspaceLookup = await this.#getWorkspaceLookupIndex();
        const projects = (
          await Promise.all(
            projectPaths.map((projectPath) =>
              this.getProject(
                projectPath,
                graphRoute.projectContextsByPath.get(projectPath),
              ),
            ),
          )
        ).map((project) =>
          workspaceLookup
            ? filterProjectInfoToActivatedRegion(project, workspaceLookup)
            : project,
        );

        return {
          problems: [...graphRoute.problems],
          projects,
        };
      },
    );

    const result = await this.#sourceGraphProjectsPromise;

    return {
      problems: [...result.problems],
      projects: result.projects.map(cloneProjectInfo),
    };
  }
}

function createProjectCacheKey(
  configPath: string,
  contextOrExtensions: CheckerProjectParseContext | string[] | undefined,
): string {
  const context = Array.isArray(contextOrExtensions)
    ? {
        checkerPresets: [],
        extensions: contextOrExtensions,
      }
    : (contextOrExtensions ?? {
        checkerPresets: [],
        extensions: [],
      });

  return JSON.stringify({
    checkerPresets: [...context.checkerPresets].sort(
      (left, right) => Number(left > right) - Number(left < right),
    ),
    configPath: normalizeAbsolutePath(configPath),
    extensions: [...context.extensions].sort(
      (left, right) => Number(left > right) - Number(left < right),
    ),
  });
}

export function cloneProjectInfo(project: ProjectInfo): ProjectInfo {
  return {
    ...project,
    checkerPresets: [...project.checkerPresets],
    configClosure: [...project.configClosure],
    extensions: [...project.extensions],
    fileNames: [...project.fileNames],
    ownedFileNames: [...project.ownedFileNames],
    references: new Set(project.references),
    resolverProjectReferences: project.resolverProjectReferences.map(
      (reference) => ({ ...reference }),
    ),
    semanticAuthority:
      project.semanticAuthority === undefined
        ? undefined
        : { ...project.semanticAuthority },
  };
}
