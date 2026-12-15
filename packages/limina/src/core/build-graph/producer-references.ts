import { analysisHash } from '#utils/analysis-hash';
import {
  canProject,
  residentProjection,
} from '../analysis-cache/resident-projection';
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
  edges: Map<string, GeneratedDependencyEdge>;
  references: Set<string>;
  facts: DependencyAnalysisResult['facts'];
  packages: DependencyAnalysisResult['packageRequests'];
}

function collectAdjacency(
  context: ReferenceImportContext,
  project: SourceProject,
  mappings: Mapping[],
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
    edges: local.dependencyEdgesByKey,
    references: source.references,
    facts: analysis.facts,
    packages: analysis.packageRequests,
  };
}

// Resolve each target against today's file ownership and native evidence.
// Only the outgoing graph is reusable. Cross-checker selection stays live.
export function projectProducerReferences(
  {
    context,
    project,
  }: { context: ReferenceImportContext; project: SourceProject },
  visit: (record: typeof addMappedReference) => void,
): void {
  const analysis = context.projectDependencyCaches.analysisCache;
  if (!context.producer || !context.analysis || !canProject(analysis)) {
    visit(addMappedReference);
    return;
  }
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
  if (!isEligible || mappings.length === 0) return;
  const version = analysisHash([
    context.config.rootDir,
    project.checkerName,
    project.dtsConfigPath,
    [...providers],
    mappings.map(({ base, target }) => [
      base.fileName,
      base.importRecord,
      target,
    ]),
  ]);
  const candidate = residentProjection<Adjacency>(
    analysis,
    'producer-references',
    project.configPath,
  );
  let row = candidate.read(version);
  if (row) candidate.hit();
  else {
    row = collectAdjacency(context, project, mappings);
    candidate.retain(version, row);
  }
  for (const [key, edge] of row.edges)
    context.dependencyEdgesByKey.set(key, edge);
  for (const reference of row.references) project.references.add(reference);
  for (const fact of row.facts) context.analysis.facts.push(fact);
  if (row.packages)
    for (const entry of row.packages)
      (context.analysis.packageRequests ??= []).push(entry);
}
