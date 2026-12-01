import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import { isDependencyContributionInput } from '../typescript-semantic/contribution-inputs';
import type { DeclarationEntry } from '../typescript-semantic/declaration-closure';
import type {
  ImporterRecord,
  InputDependency,
  NativeContextRecord,
} from './contracts';
import { analysisHash } from './identity';
import type { NativeAnalysisCache } from './native-cache';
import { analysisRecordEntries } from './record-iteration';
import type { SemanticState } from './semantic-state';
import { occurrenceKey } from './semantic-state';
import { observeTypeEnvironment } from './type-environment';

interface CaptureOptions {
  typeEntries: DeclarationEntry[];
  cache: NativeAnalysisCache;
  project: TypeScriptSemanticProject;
  state: SemanticState;
  compilerInputs: Iterable<InputDependency>;
}
function isContributionSource(options: CaptureOptions, file: string): boolean {
  return isDependencyContributionInput(options.project, file);
}
function sources(options: CaptureOptions): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const file of options.state.projectRecord.members) {
    if (isContributionSource(options, file))
      result[file] = sourceId(options, file);
  }
  return result;
}
function sourceId(options: CaptureOptions, file: string): string | null {
  const importerId = analysisHash([options.state.contextId, file]);
  return options.cache.borrowedProjectRecords.importers[importerId] ===
    undefined
    ? null
    : importerId;
}
export function isCompleteImporter(importer: ImporterRecord): boolean {
  return (
    importer.coverage === 'complete' &&
    importer.occurrences.every(
      (record) => importer.facts[occurrenceKey(record)] !== undefined,
    )
  );
}
function boundary(options: CaptureOptions): [string, boolean][] {
  const paths = new Set([
    ...options.state.projectRecord.members,
    ...options.state.edges.keys(),
    ...options.state.edges.values().flatMap((targets) => targets.values()),
  ]);
  return [...paths].map((file) => [
    file,
    options.project.workspaceSourceBoundary.has(file),
  ]);
}
export function createContextRecord(
  options: CaptureOptions,
): NativeContextRecord {
  const { project, state, cache } = options;
  const environment = observeTypeEnvironment(project, cache.inputs);
  const importers = Iterator.from(
    analysisRecordEntries(cache.borrowedProjectRecords.importers),
  )
    .map(([, importer]) => importer)
    .filter((importer) => importer.contextId === state.contextId)
    .toArray();
  const queryIds = Iterator.from(
    analysisRecordEntries(cache.borrowedProjectRecords.queries),
  )
    .filter(([, query]) => query.contextId === state.contextId)
    .map(([id]) => id)
    .toArray();
  const dependencies = new Map(
    [
      ...environment.dependencies,
      ...options.compilerInputs,
      ...importers.flatMap((item) => item.dependencies),
      ...queryIds.flatMap(
        (id) => cache.borrowedProjectRecords.queries[id].dependencies,
      ),
      ...state.projectRecord.members.map((file) =>
        cache.inputs.observe(file, 'content'),
      ),
    ].map((dependency) => [dependency.inputId, dependency]),
  );
  const sourceRecords = sources(options);
  return {
    typeEntries: structuredClone(options.typeEntries),
    project: {
      configPath: project.configPath,
      fileNames: project.fileNames,
      options: effectiveCompilerOptions(project.options),
      ...(project.projectReferences !== undefined && {
        projectReferences: project.projectReferences,
      }),
      admissionMode: project.admissionMode,
      analysisBinding: project.analysisBinding,
      sourceConfigPath: project.sourceConfigPath,
    },
    environment,
    dependencies: dependencies.values().toArray(),
    queryIds,
    sharedEnvironment: {
      dependencies: state.environmentDependencies,
      queryIds: state.environmentQueryIds,
      version: state.environmentVersion,
    },
    boundary: boundary(options),
    sources: sourceRecords,
    complete: [
      cache.hasReusableFacts(project),
      state.projectRecord.roots.every((file) =>
        Object.hasOwn(sourceRecords, file),
      ),
      importers.every(isCompleteImporter),
      queryIds.every(
        (id) =>
          cache.borrowedProjectRecords.queries[id].coverage === 'complete',
      ),
    ].every(Boolean),
  };
}
