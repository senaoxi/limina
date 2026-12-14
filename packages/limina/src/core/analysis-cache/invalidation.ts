import { residentAnalysis } from '#utils/resident-analysis';
import { currentProfile } from '../../application/analysis/observability';
import type {
  AnalysisSnapshot,
  InputDependency,
  StoredSnapshotStartup,
} from './contracts';
import type { AnalysisInputs } from './inputs';
import { analysisRecordEntries } from './record-iteration';
import type { AnalysisBlockReference } from './snapshot-shards';

const manifests = new WeakMap<
  AnalysisSnapshot,
  readonly AnalysisBlockReference[]
>();

export function bindInvalidationManifest(
  snapshot: AnalysisSnapshot,
  blocks: readonly AnalysisBlockReference[],
): void {
  if (residentAnalysis()) manifests.set(snapshot, blocks);
}

type QueryIndex = Map<string, string[]>;

// Build the inverse edges during the first dirty scan. If the index outgrows
// its allowance, finish the scan without publishing an incomplete index.
function markChangedQueries(
  snapshot: AnalysisSnapshot,
  group: 'queries' | 'runtimeQueries',
  changed: ReadonlySet<string>,
  dirty: Set<string>,
): void {
  const manifest = manifests.get(snapshot);
  const resident = manifest && residentAnalysis();
  const key = resident && JSON.stringify(['query-inputs', group, manifest]);
  const previous = key && resident?.borrow<QueryIndex>(key);
  if (previous) {
    for (const id of changed) {
      const queries = previous.get(id);
      if (queries) for (const query of queries) dirty.add(query);
    }
    currentProfile()?.metric(
      'snapshot.reused-query-index',
      ['invocation'],
      'calls',
      1,
    );
    return;
  }
  let index = key ? new Map<string, string[]>() : undefined;
  let size = 0;
  const queries = analysisRecordEntries(snapshot[group]);
  for (const [id, query] of queries) {
    if (!index) {
      if (query.dependencies.some((input) => changed.has(input.inputId)))
        dirty.add(id);
      continue;
    }
    for (const { inputId } of query.dependencies) {
      if (changed.has(inputId)) dirty.add(id);
      if (!index) continue;
      const ids = index.get(inputId);
      size += 24 + id.length * 2 + (ids ? 0 : 160 + inputId.length * 2);
      if (size > 4 * 1024 * 1024) {
        index = undefined;
        continue;
      }
      if (ids) ids.push(id);
      else index.set(inputId, [id]);
    }
  }
  if (key && index?.size) resident?.retain(key, index, size, []);
}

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
    changed: ReadonlySet<string>,
    importerVersions?: StoredSnapshotStartup['importerVersions'],
  ) {
    this.#snapshot = snapshot;
    if (snapshot === undefined) return;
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

  #invalidate(snapshot: AnalysisSnapshot, changed: ReadonlySet<string>): void {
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

    markChangedQueries(snapshot, 'queries', changed, this.resolutionDirty);
    // Runtime-only queries cannot dirty Native semantics.
    markChangedQueries(
      snapshot,
      'runtimeQueries',
      changed,
      this.runtimeResolutionDirty,
    );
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
