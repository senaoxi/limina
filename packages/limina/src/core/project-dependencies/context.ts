import type { AstroSemanticProject } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import { getAstroSourceProject } from '../astro-semantic/project';
import type { AutoScopeProject } from '../build-graph/auto-checker-types';
import type { LockedSemanticAuthority } from '../build-graph/checker-ownership-types';
import type { GovernedSourceUnit, SourceProject } from '../build-graph/types';
import type { ProjectInfo } from '../import-graph/project-types';
import { createSvelteSourceProject } from '../svelte-semantic/project';
import type { SvelteSemanticProject } from '../svelte-semantic/types';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import { getEffectiveImporterRoots } from '../typescript-semantic/effective-roots';
import type { ProjectSemanticContext } from './contracts';

interface SemanticContextProject {
  analysisChecker?: string;
  virtualFiles?: ReadonlyMap<string, string>;
  analysisGeneration: number;
  astroSemanticProject?: AstroSemanticProject;
  configPath: string;
  extensions: readonly string[];
  fileNames: readonly string[];
  options: ts.CompilerOptions;
  packageRootByFileName: ReadonlyMap<string, string>;
  packageRootDir: string;
  references: readonly ts.ProjectReference[];
  resolverConfigPath: string;
  sourceConfigPath?: string;
  svelteSemanticProject?: SvelteSemanticProject;
  vueSemanticIdentity?: ProjectSemanticContext['vueSemanticIdentity'];
  workspaceSourceBoundary: WorkspaceSourceBoundary;
}

function createContext(options: {
  authority: LockedSemanticAuthority;
  project: SemanticContextProject;
}): ProjectSemanticContext {
  return {
    analysisChecker: options.project.analysisChecker,
    virtualFiles: options.project.virtualFiles,
    astroSemanticProject: options.project.astroSemanticProject,
    compilerOptions: options.project.options,
    configPath: normalizeAbsolutePath(options.project.configPath),
    extensions: [...options.project.extensions],
    fileNames: getEffectiveImporterRoots(options.project),
    generation: options.project.analysisGeneration,
    packageRootByFileName: new Map(options.project.packageRootByFileName),
    packageRootDir: normalizeAbsolutePath(options.project.packageRootDir),
    references: options.project.references.map((reference) => ({
      ...reference,
    })),
    resolverConfigPath: normalizeAbsolutePath(
      options.project.resolverConfigPath,
    ),
    semanticAuthority: { ...options.authority },
    sourceConfigPath:
      options.project.sourceConfigPath === undefined
        ? undefined
        : normalizeAbsolutePath(options.project.sourceConfigPath),
    svelteSemanticProject: options.project.svelteSemanticProject,
    vueSemanticIdentity: options.project.vueSemanticIdentity,
    workspaceSourceBoundary: options.project.workspaceSourceBoundary,
  };
}

function packageRootsForFiles(
  fileNames: readonly string[],
  packageRootDirectory: string,
): Map<string, string> {
  return new Map(
    fileNames.map((fileName) => [
      normalizeAbsolutePath(fileName),
      packageRootDirectory,
    ]),
  );
}

function getSourceAnalysisGeneration(project: SourceProject): number {
  return (
    project.context.vueSemanticIdentity?.generation ??
    project.analysisGeneration ??
    0
  );
}

function getSourceAstroProject(
  source: GovernedSourceUnit | undefined,
): AstroSemanticProject | undefined {
  return source?.astroSemanticProject;
}

function getSourceSvelteProject(
  source: GovernedSourceUnit | undefined,
): SvelteSemanticProject | undefined {
  return source?.svelteSemanticProject;
}

export function createAutoProjectSemanticContext(options: {
  authority: LockedSemanticAuthority;
  project: AutoScopeProject;
  workspaceSourceBoundary: WorkspaceSourceBoundary;
}): ProjectSemanticContext {
  return createContext({
    authority: options.authority,
    project: {
      virtualFiles: options.project.virtualFiles,
      analysisChecker: options.project.context.checkerPresets.join(':'),
      analysisGeneration: options.project.analysisGeneration,
      astroSemanticProject:
        options.authority.family === 'astro'
          ? getAstroSourceProject(
              options.project,
              options.project.packageRootDir,
            )
          : undefined,
      configPath: options.project.configPath,
      extensions: options.project.context.extensions,
      fileNames: options.project.fileNames,
      options: options.project.options,
      packageRootByFileName: options.project.packageRootByFileName,
      packageRootDir: options.project.packageRootDir,
      references: options.project.references,
      resolverConfigPath: options.project.configPath,
      sourceConfigPath: options.project.configPath,
      svelteSemanticProject:
        options.authority.family === 'svelte'
          ? createSvelteSourceProject({
              source: options.project,
              packageRootDir: options.project.packageRootDir,
            })
          : undefined,
      vueSemanticIdentity: options.project.context.vueSemanticIdentity,
      workspaceSourceBoundary: options.workspaceSourceBoundary,
    },
  });
}

export function createSourceProjectSemanticContext(options: {
  authority: LockedSemanticAuthority;
  project: SourceProject;
  source?: GovernedSourceUnit;
  workspaceSourceBoundary: WorkspaceSourceBoundary;
}): ProjectSemanticContext {
  const execution = options.project.executionConfig;
  return createContext({
    authority: options.authority,
    project: {
      virtualFiles: execution?.virtualFiles ?? options.project.virtualFiles,
      analysisGeneration: getSourceAnalysisGeneration(options.project),
      analysisChecker: options.project.context.checkerPresets.join(':'),
      astroSemanticProject: getSourceAstroProject(options.source),
      configPath: options.project.configPath,
      extensions: options.project.context.extensions,
      fileNames: options.project.fileNames,
      options: execution?.options ?? options.project.options,
      packageRootByFileName: packageRootsForFiles(
        options.project.ownedFileNames,
        options.project.packageRootDir,
      ),
      packageRootDir: options.project.packageRootDir,
      references:
        execution?.references ?? options.project.sourceConfigReferences,
      resolverConfigPath: execution?.configPath ?? options.project.configPath,
      sourceConfigPath: options.project.configPath,
      svelteSemanticProject: getSourceSvelteProject(options.source),
      vueSemanticIdentity: options.project.context.vueSemanticIdentity,
      workspaceSourceBoundary: options.workspaceSourceBoundary,
    },
  });
}

export function createParsedProjectSemanticContext(options: {
  authority: LockedSemanticAuthority;
  packageRootDir: string;
  project: ProjectInfo;
  workspaceSourceBoundary: WorkspaceSourceBoundary;
}): ProjectSemanticContext {
  return createContext({
    authority: options.authority,
    project: {
      analysisGeneration: options.project.analysisGeneration,
      virtualFiles: options.project.virtualFiles,
      analysisChecker: options.project.checkerPresets.join(':'),
      astroSemanticProject: options.project.astroSemanticProject,
      configPath: options.project.configPath,
      extensions: options.project.extensions,
      fileNames: options.project.fileNames,
      options: options.project.options,
      packageRootByFileName: packageRootsForFiles(
        options.project.ownedFileNames,
        options.packageRootDir,
      ),
      packageRootDir: options.packageRootDir,
      references: options.project.resolverProjectReferences,
      resolverConfigPath:
        options.project.executionConfigPath ??
        options.project.resolverConfigPath,
      sourceConfigPath: options.project.resolverConfigPath,
      svelteSemanticProject: options.project.svelteSemanticProject,
      vueSemanticIdentity: options.project.vueSemanticIdentity,
      workspaceSourceBoundary: options.workspaceSourceBoundary,
    },
  });
}
