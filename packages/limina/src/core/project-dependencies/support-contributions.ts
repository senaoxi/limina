import { projectObservedDeclarationClosure } from '../declaration-governance/projection';
import type { ClosureFact } from '../typescript-semantic/declaration-closure';
import { createImportRecordIdentity } from '../typescript-semantic/import-record';
import { projectNativeDeclarationClosure } from '../typescript-semantic/native-closure';
import type {
  ProjectDependencyCollection,
  ProjectDependencyRequest,
} from './contracts';
import { addDeclarationProjection } from './declaration-projection';
import { collectProjectDependencyRecord } from './direct-dependency-record';
import { getDependencyCheckerTarget } from './evidence';

export function collectSupportContributions(
  collection: ProjectDependencyCollection,
  request: ProjectDependencyRequest,
): void {
  if (request.context.semanticAuthority.family === 'vue') {
    collectObservedSupportContributions(collection, request);
    return;
  }
  const context = request.typeScriptSemanticContext;
  if (context === undefined) return;
  collection.nativeEvidence = context!.nativeEvidence;
  const projection = projectNativeDeclarationClosure(
    context!,
    {
      configPath: request.context.configPath,
      fileNames: request.context.fileNames,
      options: request.context.compilerOptions,
      workspaceSourceBoundary: request.context.workspaceSourceBoundary,
    },
    request.managedOutputLookup,
  );
  addDeclarationProjection(collection, request, projection);
  const roots = new Set(request.context.fileNames);
  const supportRecords = projection.records.filter(
    (record) => !roots.has(record.filePath),
  );
  for (const importRecord of supportRecords) {
    collectProjectDependencyRecord({ collection, request, importRecord });
  }
}
function vueSupportFiles(request: ProjectDependencyRequest) {
  const inputs =
    request.importAnalysis.collectCheckerSupportInputs?.({
      checkerPresets: [],
      extensions: [...request.context.extensions],
      semanticFamily: 'vue',
      vueSemanticIdentity: request.context.vueSemanticIdentity,
    }) ?? [];
  return new Map(inputs.map((input) => [input.filePath, input.records]));
}

function currentVueSupportFiles(request: ProjectDependencyRequest) {
  const projected = request.vueGraphFacts?.support();
  let live = projected === undefined ? vueSupportFiles(request) : undefined;
  // A missing query can start live collection while the closure is walking.
  return () =>
    projected?.isCurrent() ? projected : (live ??= vueSupportFiles(request));
}

function createDependencyFactReader(collection: ProjectDependencyCollection) {
  const dependencies = new Map<
    string,
    ProjectDependencyCollection['dependencies'][number]
  >();
  let indexedCount = 0;
  return (key: string): ClosureFact => {
    // Collection only appends dependencies while this closure is projected.
    // Preserve Array.find's first match, including duplicate occurrences.
    while (indexedCount < collection.dependencies.length) {
      const dependency = collection.dependencies[indexedCount++]!;
      const identity = createImportRecordIdentity(dependency.importRecord);
      if (!dependencies.has(identity)) dependencies.set(identity, dependency);
    }
    return dependencyFact(dependencies.get(key));
  };
}
function dependencyFact(
  dependency: ProjectDependencyCollection['dependencies'][number] | undefined,
): ClosureFact {
  if (!dependency) return { target: null, referenceRequirement: null };
  return {
    target: getDependencyCheckerTarget(dependency.evidence),
    referenceRequirement: dependency.referenceRequirement,
    ...checkerQualification(dependency),
  };
}
function checkerQualification(
  dependency: ProjectDependencyCollection['dependencies'][number],
) {
  const evidence = dependency.evidence.checker;
  if (evidence.kind === 'native' || evidence.kind === 'framework')
    return {
      redirect: evidence.fact.redirect,
      eligibility: evidence.fact.eligibility,
    };
  return {};
}

function collectObservedSupportContributions(
  collection: ProjectDependencyCollection,
  request: ProjectDependencyRequest,
): void {
  const roots = new Set(request.context.fileNames);
  const supportFiles = currentVueSupportFiles(request);
  const rootRecords = [
    ...collection.dependencies,
    ...collection.observations.filter((item) => 'importRecord' in item),
  ].flatMap((item) => ('importRecord' in item ? [item.importRecord] : []));
  const recordsByRoot = Map.groupBy(rootRecords, (record) => record.filePath);
  const facts = new Map<string, ClosureFact>();
  const readDependencyFact = createDependencyFactReader(collection);
  const projection = projectObservedDeclarationClosure({
    configPath: request.context.configPath,
    entries: [
      ...request.context.fileNames.map((fileName) => ({
        kind: 'root' as const,
        fileName,
      })),
      ...(request.importAnalysis.collectCheckerTypeEnvironmentEntries?.({
        checkerPresets: [],
        extensions: [...request.context.extensions],
        semanticFamily: 'vue',
        vueSemanticIdentity: request.context.vueSemanticIdentity,
      }) ?? []),
    ],
    incomplete: [],
    loaded: (file) => supportFiles().has(file),
    records: (file) => {
      if (roots.has(file)) return recordsByRoot.get(file) ?? [];
      const current = supportFiles();
      return (
        ('read' in current ? current.read?.(file) : current.get(file)) ?? []
      );
    },
    fact: (record) => {
      const key = createImportRecordIdentity(record);
      const cached = facts.get(key);
      if (cached) return cached;
      if (!roots.has(record.filePath))
        collectProjectDependencyRecord({
          collection,
          request,
          importRecord: record,
        });
      const fact = readDependencyFact(key);
      facts.set(key, fact);
      return fact;
    },
  });
  addDeclarationProjection(collection, request, projection);
}
