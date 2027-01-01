import type { CheckerProjectParseContext } from '#checkers';
import type { AnalysisProviderSet } from '#core';
import { uniqueCodeUnitSortedStrings as uniqueSortedStrings } from '#utils/collections';
import { cloneCompilerOptions } from '#utils/compiler-options';
import { existsSync } from 'node:fs';
import { peekGovernedSourceConfig } from '../build-graph/governed-sources';
import type {
  GovernedSourceUnit,
  SourceCheckGraph,
} from '../build-graph/types';
import { filterProjectInfoToActivatedRegion } from '../import-graph/project-lookup';
import type { ProjectInfo } from '../import-graph/project-types';
import { createUnitByProjectPath } from '../project-dependencies/project-alignment';
import { joinTaskReads } from '../promise';
import type { WorkspaceLookupIndex } from '../workspace/lookup';

export interface SourceProjectEntry {
  sourceConfigPath?: string;
  checkerNames: string[];
  companionFileNames: string[];
  governingProject?: ProjectInfo;
  fileNames: string[];
  project: ProjectInfo;
}

function addCheckerName(
  namesByPath: Map<string, string[]>,
  configPath: string,
  checkerName: string,
): void {
  namesByPath.set(
    configPath,
    uniqueSortedStrings([...(namesByPath.get(configPath) ?? []), checkerName]),
  );
}

function addCheckerMappings(options: {
  checkerName: string;
  namesByPath: Map<string, string[]>;
  sourceToDts: Map<string, string>;
}): void {
  for (const dtsConfigPath of options.sourceToDts.values()) {
    addCheckerName(options.namesByPath, dtsConfigPath, options.checkerName);
  }
}

function addGovernedCheckerMappings(options: {
  generatedGraph: SourceCheckGraph;
  namesByPath: Map<string, string[]>;
}): void {
  for (const [checkerName, governedSources] of options.generatedGraph
    .governedSources) {
    addGovernedCheckerUnitMappings({
      checkerName,
      governedSources,
      namesByPath: options.namesByPath,
    });
  }
}

function addGovernedCheckerUnitMappings(options: {
  checkerName: string;
  governedSources: ReadonlyMap<string, GovernedSourceUnit>;
  namesByPath: Map<string, string[]>;
}): void {
  for (const unit of options.governedSources.values()) {
    addCheckerName(options.namesByPath, unit.configPath, options.checkerName);
    addGovernedProjectionMapping({ ...options, unit });
  }
}

function addGovernedProjectionMapping(options: {
  checkerName: string;
  namesByPath: Map<string, string[]>;
  unit: GovernedSourceUnit;
}): void {
  if (options.unit.buildProjection.kind === 'framework-checker') return;
  addCheckerName(
    options.namesByPath,
    'buildConfigPath' in options.unit.buildProjection
      ? options.unit.buildProjection.buildConfigPath
      : options.unit.buildProjection.dtsConfigPath,
    options.checkerName,
  );
}

function createGeneratedProjectCheckerNamesByPath(
  generatedGraph: SourceCheckGraph,
): Map<string, string[]> {
  const namesByPath = new Map<string, string[]>();
  addGovernedCheckerMappings({ generatedGraph, namesByPath });

  for (const [checkerName, sourceToDts] of generatedGraph.sourceToDts) {
    addCheckerMappings({ checkerName, namesByPath, sourceToDts });
  }

  return namesByPath;
}

async function getCompanionFileNames(options: {
  hydrated?: boolean;
  generatedGraph: SourceCheckGraph;
  project: ProjectInfo;
  providers: AnalysisProviderSet;
}): Promise<string[]> {
  const companionPath = options.project.resolverConfigPath;
  if (!existsSync(companionPath)) return [];
  const companion = await options.providers.tsconfig.getProject(
    companionPath,
    options.project,
    options.hydrated ||
      options.generatedGraph.purpose === 'source' ||
      options.generatedGraph.dependencyAnalysis?.referenceValidation?.state ===
        'denied'
      ? options.generatedGraph
      : undefined,
  );
  return companion.fileNames;
}

// Source consumes the current Checker's source options and direct members.
// The generated project path remains the routing key. It is not a second
// compiler authority for imports, resource lookup or Knip aliases.
function frozenSourceEntry(
  unit: GovernedSourceUnit,
  projectPath: string,
  checkerNames: string[],
  workspaceLookup: WorkspaceLookupIndex,
  generation: number,
): SourceProjectEntry | undefined {
  const parsed = peekGovernedSourceConfig(unit);
  if (
    !parsed?.direct ||
    parsed.direct.analysisGeneration !== generation ||
    unit.executionConfig !== undefined
  )
    return undefined;
  const { configPath, context, ownedFileNames } = unit;
  const fileNames = ownedFileNames.filter((file) =>
    workspaceLookup.isInsideActivatedRegion(file),
  );
  const governingProject: ProjectInfo = {
    configPath,
    resolverConfigPath: configPath,
    analysisGeneration: generation,
    configClosure: [...parsed.configClosure],
    options: cloneCompilerOptions(parsed.options),
    references: new Set(
      parsed.direct.references.map((reference) => reference.path),
    ),
    resolverProjectReferences: parsed.direct.references,
    checkerPresets: [...context.checkerPresets],
    extensions: [...context.extensions],
    vueSemanticIdentity: context.vueSemanticIdentity,
    astroSemanticProject: unit.astroSemanticProject,
    svelteSemanticProject: unit.svelteSemanticProject,
    semanticAuthority: { ...unit.semanticAuthority },
    ownedFileNames: fileNames,
    fileNames,
  };
  return {
    checkerNames,
    sourceConfigPath: configPath,
    companionFileNames: ownedFileNames,
    fileNames,
    governingProject,
    project:
      projectPath === configPath
        ? governingProject
        : {
            ...governingProject,
            configPath: projectPath,
            references: new Set(unit.declarationReferences),
          },
  };
}

async function createSourceProjectEntry(options: {
  hydrated?: boolean;
  generatedGraph: SourceCheckGraph;
  checkerNames: readonly string[];
  context?: CheckerProjectParseContext;
  projectPath: string;
  providers: AnalysisProviderSet;
  unit?: GovernedSourceUnit;
  workspaceLookup: WorkspaceLookupIndex;
}): Promise<SourceProjectEntry> {
  const checkerNames = [...options.checkerNames];
  if (
    options.unit &&
    !options.hydrated &&
    options.generatedGraph.dependencyAnalysis?.referenceValidation?.state ===
      'admitted'
  ) {
    const source = frozenSourceEntry(
      options.unit,
      options.projectPath,
      checkerNames,
      options.workspaceLookup,
      options.providers.projectConfigs.generation,
    );
    if (source) return source;
  }
  const parsed = await options.providers.tsconfig.getProject(
    options.projectPath,
    options.unit?.context ?? options.context,
    options.hydrated ||
      options.generatedGraph.purpose === 'source' ||
      options.generatedGraph.dependencyAnalysis?.referenceValidation?.state ===
        'denied'
      ? options.generatedGraph
      : undefined,
  );
  if (options.unit !== undefined) {
    const { context, ownedFileNames } = options.unit;
    const fileNames = ownedFileNames.filter((fileName) =>
      options.workspaceLookup.isInsideActivatedRegion(fileName),
    );
    return {
      checkerNames,
      companionFileNames: ownedFileNames,
      sourceConfigPath: options.unit.configPath,
      fileNames,
      project: {
        ...parsed,
        checkerPresets: [...context.checkerPresets],
        extensions: [...context.extensions],
        vueSemanticIdentity: context.vueSemanticIdentity,
        fileNames,
        ownedFileNames: fileNames,
      },
    };
  }

  const project = filterProjectInfoToActivatedRegion(
    parsed,
    options.workspaceLookup,
  );
  const companionFileNames = await getCompanionFileNames({
    ...options,
    project,
  });
  return {
    checkerNames,
    companionFileNames,
    fileNames: uniqueSortedStrings(
      [...project.fileNames, ...companionFileNames].filter((fileName) =>
        options.workspaceLookup.isInsideActivatedRegion(fileName),
      ),
    ),
    project,
  };
}

export async function createSourceProjectEntries(options: {
  hydrated?: boolean;
  generatedGraph: SourceCheckGraph;
  projectContextsByPath: ReadonlyMap<string, CheckerProjectParseContext>;
  projectPaths: string[];
  providers: AnalysisProviderSet;
  workspaceLookup: WorkspaceLookupIndex;
}): Promise<SourceProjectEntry[]> {
  const unitByPath = createUnitByProjectPath(options.generatedGraph);
  const checkerNames = createGeneratedProjectCheckerNamesByPath(
    options.generatedGraph,
  );
  return joinTaskReads(
    options.projectPaths.map((projectPath) =>
      createSourceProjectEntry({
        ...options,
        checkerNames: checkerNames.get(projectPath) ?? [],
        context: options.projectContextsByPath.get(projectPath),
        projectPath,
        unit: unitByPath.get(projectPath),
      }),
    ),
  );
}
