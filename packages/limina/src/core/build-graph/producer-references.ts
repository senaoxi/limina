import { currentProfile } from '../../application/analysis/observability';
import {
  canProject,
  residentProjection,
} from '../analysis-cache/resident-projection';
import type { ReferenceDependency } from '../project-dependencies/reference-facts';
import { producerReferenceVersion } from './producer-reference-inputs';
import { getDtsConfigPathForSourcePath } from './project-indexes';
import type { ReferenceImportContext } from './reference-import-types';
import { addMappedReference } from './reference-recording';
import type {
  DependencyAnalysisResult,
  GeneratedDependencyEdge,
  SourceProject,
} from './types';

type Mapping = Parameters<typeof addMappedReference>[0];
interface Adjacency {
  edges: [string, GeneratedDependencyEdge][];
  references: string[];
  providers: [string, string][];
  facts: DependencyAnalysisResult['facts'];
  packages: DependencyAnalysisResult['packageRequests'];
}

function collectAdjacency(
  context: ReferenceImportContext,
  project: SourceProject,
  mappings: Mapping[],
  providers: Map<string, string>,
): Adjacency {
  const analysis: DependencyAnalysisResult = {
    complete: true,
    facts: [],
    diagnostics: [],
  };
  const local = {
    ...context,
    analysis,
    dependencyEdgesByKey: new Map<string, GeneratedDependencyEdge>(),
  };
  const source = { ...project, references: new Set<string>() };
  for (const { base, target } of mappings)
    addMappedReference({
      base: { ...base, context: local, project: source },
      target,
    });
  return {
    edges: [...local.dependencyEdgesByKey],
    references: [...source.references],
    providers: [...providers],
    facts: analysis.facts,
    packages: analysis.packageRequests,
  };
}

function mapReferences(
  context: ReferenceImportContext,
  project: SourceProject,
  visit: (record: typeof addMappedReference) => void,
): Adjacency | undefined {
  const profile = currentProfile();
  profile?.metric(
    'daemon.producer-references.mapped',
    ['project', profile.project(project.configPath)],
    'calls',
    1,
  );
  const mappings: Mapping[] = [];
  const providers = new Map<string, string>();
  let isEligible = true;
  visit((mapping) => {
    if (isEligible) {
      const sourceConfigPath = mapping.target.targetSourceConfigPath;
      const path =
        providers.get(sourceConfigPath) ??
        getDtsConfigPathForSourcePath({
          checkerName: project.checkerName,
          dtsProjectsBySourcePath: context.dtsProjectsBySourcePath,
          sourceConfigPath,
        });
      if (path) {
        providers.set(sourceConfigPath, path);
        mappings.push(mapping);
        return;
      }
      isEligible = false;
      for (const prior of mappings) addMappedReference(prior);
    }
    addMappedReference(mapping);
  });
  return !isEligible || mappings.length === 0
    ? undefined
    : collectAdjacency(context, project, mappings, providers);
}

export function projectProducerReferences(
  {
    context,
    project,
  }: { context: ReferenceImportContext; project: SourceProject },
  dependencies: readonly ReferenceDependency[],
  visit: (record: typeof addMappedReference) => void,
): void {
  if (dependencies.length === 0) return;
  const analysis = context.projectDependencyCaches.analysisCache;
  if (
    context.svelteConsumerView ||
    !context.analysis ||
    !canProject(analysis)
  ) {
    visit(addMappedReference);
    return;
  }
  const version = producerReferenceVersion(context, project, dependencies);
  if (!version) {
    visit(addMappedReference);
    return;
  }
  const candidate = residentProjection<Adjacency>(
    analysis,
    'producer-references',
    project.configPath,
  );
  let row = candidate.borrow(version);
  if (
    row &&
    row.providers.every(
      ([sourceConfigPath, path]) =>
        getDtsConfigPathForSourcePath({
          checkerName: project.checkerName,
          dtsProjectsBySourcePath: context.dtsProjectsBySourcePath,
          sourceConfigPath,
        }) === path,
    )
  )
    candidate.hit();
  else {
    const problemCount = context.problems.length;
    row = mapReferences(context, project, visit);
    if (!row) return;
    if (context.problems.length === problemCount)
      candidate.retain(version, row, 'immutable');
  }
  for (const [key, edge] of row.edges)
    context.dependencyEdgesByKey.set(key, edge);
  for (const reference of row.references) project.references.add(reference);
  for (const fact of row.facts) context.analysis.facts.push(fact);
  if (row.packages)
    for (const entry of row.packages)
      (context.analysis.packageRequests ??= []).push(entry);
}
