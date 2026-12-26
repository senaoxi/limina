import type { AnalysisProviderSet } from '#core';
import { compareCodeUnits } from '#utils/collections';
import { setImmediate } from 'node:timers/promises';
import type { EpochInputs } from '../analysis-cache/epoch-inputs';
import { FileOwnerLookup } from '../build-graph/file-owner-lookup';
import type { SourceCheckGraph } from '../build-graph/types';
import type { ProjectDependencyCollection } from '../project-dependencies/contracts';
import { createUnitByProjectPath } from '../project-dependencies/project-alignment';
import type { CollectSourceGraphProjectExtensionsResult } from '../tsconfig/actions';
import { createWorkspaceSourceBoundaryFromProjects } from '../typescript-semantic';
import type { WorkspaceLookupIndex } from '../workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import { prepareRuntimeProjectFacts } from './governance';
import { ResourceFactCollector, type ResourceProjectFacts } from './resource';
import {
  createSourceProjectEntries,
  type SourceProjectEntry,
} from './source-entries';
import { planRuleSubscriptions } from './subscription';

export interface SourceProjectFacts {
  readonly runtime: ProjectDependencyCollection;
  readonly resources: ResourceProjectFacts;
}

export interface SourceGovernanceFacts {
  readonly entries: SourceProjectEntry[];
  readonly projectFacts: ReadonlyMap<string, SourceProjectFacts>;
}

interface SourceFactInputs {
  providers: AnalysisProviderSet;
  generatedGraph: SourceCheckGraph;
  graphRoute: CollectSourceGraphProjectExtensionsResult;
  workspaceLookup: WorkspaceLookupIndex;
  pathIndex: WorkspaceRegionPathIndex;
  rootDir: string;
}

export function prepareSourceProjectEntries(
  options: SourceFactInputs & { hydrated?: boolean },
): Promise<SourceProjectEntry[]> {
  const { providers, graphRoute, workspaceLookup } = options;
  providers.facts.requireProduct('resource');
  return createSourceProjectEntries({
    hydrated: options.hydrated,
    generatedGraph: options.generatedGraph,
    providers,
    workspaceLookup,
    projectPaths: graphRoute.projectExtensionsByPath
      .keys()
      .toArray()
      .sort(compareCodeUnits),
    projectContextsByPath: graphRoute.projectContextsByPath,
  });
}

export type SourceFactConsumer = (
  entry: SourceProjectEntry,
  facts: SourceProjectFacts,
) => void;

export async function collectSourceProjectFacts(
  options: SourceFactInputs & {
    targetPaths?: ReadonlySet<string>;
    projectInputs?: (projectPath: string) => EpochInputs;
  },
  entries: readonly SourceProjectEntry[],
  consume: SourceFactConsumer,
): Promise<void> {
  const { providers, workspaceLookup } = options;
  // A reduced collection target cannot change ownership or the semantic boundary.
  const workspaceSourceBoundary = providers.facts.hasWorkspaceSourceBoundary()
    ? providers.facts.getWorkspaceSourceBoundary()
    : createWorkspaceSourceBoundaryFromProjects(entries, {
        membership: new FileOwnerLookup(entries.map((entry) => entry.project)),
        isWorkspaceFile: (file) =>
          options.pathIndex.findPackageForPath(file) !== null,
      });
  const view = providers.facts.createSubscribedView(
    planRuleSubscriptions(['source:import-authority']),
  );
  const unitByPath = createUnitByProjectPath(options.generatedGraph);
  const sharedResources = options.projectInputs
    ? undefined
    : new ResourceFactCollector(workspaceLookup);
  async function collectProject(entry: SourceProjectEntry): Promise<void> {
    const project = {
      ...entry.project,
      fileNames: entry.fileNames,
      ownedFileNames: entry.fileNames,
    };
    const unit = unitByPath.get(project.configPath);
    const owner =
      workspaceLookup.findOwnerForFile(project.configPath) ??
      (entry.fileNames[0] === undefined
        ? null
        : workspaceLookup.findOwnerForFile(entry.fileNames[0]));
    const runtime = await prepareRuntimeProjectFacts({
      view,
      providers,
      project,
      unit,
      workspaceSourceBoundary,
      packageRootDir:
        unit?.packageRootDir ?? owner?.directory ?? options.rootDir,
    });
    const failure = runtime.failures[0];
    if (failure !== undefined)
      throw new Error(
        `Source-check semantic dependency collection failed at ${failure.stage}: ${failure.reason}`,
      );
    const governingProject =
      entry.governingProject ??
      (unit === undefined || unit.configPath === project.configPath
        ? project
        : await providers.tsconfig.getProject(
            unit.configPath,
            unit.context,
            options.generatedGraph.purpose === 'source' ||
              options.generatedGraph.dependencyAnalysis?.referenceValidation
                ?.state === 'denied'
              ? options.generatedGraph
              : undefined,
          ));
    const collector =
      sharedResources ?? new ResourceFactCollector(workspaceLookup);
    try {
      const resources = collector.collect({
        collection: runtime,
        project: governingProject,
        checkerNames: entry.checkerNames,
        typeEvidence: providers.typeEvidence,
      });
      consume(entry, { runtime, resources });
    } finally {
      if (!sharedResources) collector.dispose();
    }
    providers.typeEvidence.completeProject(governingProject.configPath);
  }
  try {
    for (const entry of entries) {
      if (
        options.targetPaths &&
        !options.targetPaths.has(entry.project.configPath)
      )
        continue;
      const inputs = options.projectInputs?.(entry.project.configPath);
      if (inputs) await inputs.run(() => collectProject(entry));
      else await collectProject(entry);
      await setImmediate();
    }
  } finally {
    sharedResources?.dispose();
  }
}

export async function prepareSourceProjectFacts(
  options: SourceFactInputs,
): Promise<SourceGovernanceFacts> {
  const entries = await prepareSourceProjectEntries(options);
  const projectFacts = new Map<string, SourceProjectFacts>();
  await collectSourceProjectFacts(options, entries, ({ project }, facts) => {
    projectFacts.set(project.configPath, facts);
  });
  return { entries, projectFacts };
}
