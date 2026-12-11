import type {
  AnalysisSnapshot,
  InputDependency,
  StoredSnapshotStartup,
} from './contracts';
import type { AnalysisInputs } from './inputs';
import { analysisRecordEntries } from './record-iteration';

/**
Rebuilt from forward records; no second persistent source of truth.
*/
export class AnalysisInvalidation {
  readonly #snapshot: AnalysisSnapshot | undefined;
  readonly resolutionDirty: Set<string> = new Set<string>();
  readonly runtimeResolutionDirty: Set<string> = new Set<string>();
  readonly semanticDirty: Set<string> = new Set<string>();
  readonly contextDirty: Set<string> = new Set<string>();
  readonly syntaxDirty: Set<string> = new Set<string>();

  constructor(
    snapshot: AnalysisSnapshot | undefined,
    inputs: AnalysisInputs,
    importerVersions?: StoredSnapshotStartup['importerVersions'],
  ) {
    this.#snapshot = snapshot;
    if (snapshot === undefined) return;
    const changed = new Set<string>();
    for (const [id, input] of analysisRecordEntries(snapshot.inputs))
      if (!inputs.valid({ inputId: id, expectedVersion: input.version }))
        changed.add(id);
    if (changed.size > 0) this.#invalidate(snapshot, changed);
    const importers =
      importerVersions ?? analysisRecordEntries(snapshot.importers);
    for (const [id, importer] of importers)
      if (
        inputs.observe(importer.filePath, 'content').expectedVersion !==
        importer.sourceVersion
      )
        this.syntaxDirty.add(id);
  }

  #invalidate(snapshot: AnalysisSnapshot, changed: Set<string>): void {
    const isInputChanged = (input: InputDependency): boolean =>
      changed.has(input.inputId);
    const isQueryDirty = (id: string): boolean => this.resolutionDirty.has(id);
    const resolutionContexts = new Set<string>();
    const semanticContexts = new Set<string>();
    for (const [id, context] of analysisRecordEntries(snapshot.contexts)) {
      if (context.environment.dependencies.some(isInputChanged)) {
        resolutionContexts.add(id);
        semanticContexts.add(id);
      } else if (context.sharedEnvironment.dependencies.some(isInputChanged)) {
        semanticContexts.add(id);
      }
    }

    for (const [id, query] of analysisRecordEntries(snapshot.queries))
      if (query.dependencies.some(isInputChanged)) this.resolutionDirty.add(id);
    // Runtime-only query invalidation is strictly isolated from Native semanticDirty.
    for (const [id, query] of analysisRecordEntries(snapshot.runtimeQueries))
      if (query.dependencies.some(isInputChanged))
        this.runtimeResolutionDirty.add(id);
    if (resolutionContexts.size > 0)
      for (const [, importer] of analysisRecordEntries(snapshot.importers))
        if (resolutionContexts.has(importer.contextId))
          for (const id of importer.queryIds) this.resolutionDirty.add(id);

    // A query dirtied in one context can also serve another context.
    for (const [id, context] of analysisRecordEntries(snapshot.contexts))
      if (context.sharedEnvironment.queryIds.some(isQueryDirty))
        semanticContexts.add(id);
    for (const [id, importer] of analysisRecordEntries(snapshot.importers))
      if (
        semanticContexts.has(importer.contextId) ||
        importer.dependencies.some(isInputChanged) ||
        importer.queryIds.some(isQueryDirty)
      )
        this.semanticDirty.add(id);
  }

  invalidateContext(id: string): void {
    this.contextDirty.add(id);
    const snapshot = this.#snapshot;
    if (snapshot === undefined) return;
    for (const [key, query] of analysisRecordEntries(snapshot.queries))
      if (query.contextId === id) this.resolutionDirty.add(key);
    for (const [key, importer] of analysisRecordEntries(snapshot.importers))
      if (importer.contextId === id) this.semanticDirty.add(key);
  }
}
