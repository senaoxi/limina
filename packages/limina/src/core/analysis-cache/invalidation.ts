import { residentAnalysis } from '#utils/resident-analysis';
import { currentProfile } from '../../application/analysis/observability';
import type {
  AnalysisSnapshot,
  InputDependency,
  StoredSnapshotStartup,
} from './contracts';
import type { AnalysisInputs } from './inputs';
import { analysisRecordEntries } from './record-iteration';
import type {
  AnalysisBlockReference,
  SnapshotRecordGroups,
} from './snapshot-shards';

// Edges contain only detached ids. A page can outlive its decoded records,
// but a join between two pages belongs to the selected snapshot alone.
class Edges {
  readonly #targets = new Map<string, string[]>();
  bytes = 0;

  add(key: string, id: string): void {
    const ids = this.#targets.get(key);
    this.bytes += 24 + id.length * 2;
    if (ids) ids.push(id);
    else {
      this.#targets.set(key, [id]);
      this.bytes += 160 + key.length * 2;
    }
  }

  inputs(dependencies: readonly InputDependency[], id: string): void {
    for (const { inputId } of dependencies) this.add(inputId, id);
  }

  copy(key: string, into: Set<string>): void {
    const ids = this.#targets.get(key);
    if (ids) for (const id of ids) into.add(id);
  }

  collect(keys: ReadonlySet<string>, into: Set<string>): void {
    if (keys.size < this.#targets.size) {
      for (const key of keys) this.copy(key, into);
    } else if (keys.size > 0) {
      for (const [key, ids] of this.#targets)
        if (keys.has(key)) for (const id of ids) into.add(id);
    }
  }
}

export class InvalidationPage {
  readonly #environment = new Edges();
  readonly #shared = new Edges();
  readonly #resolved = new Edges();
  readonly #runtime = new Edges();
  readonly #imported = new Edges();
  readonly #queryOwners = new Edges();
  readonly #contextQueries = new Edges();
  readonly #contextImporters = new Edges();
  readonly #queryContexts = new Edges();
  readonly #queryImporters = new Edges();

  constructor(rows: SnapshotRecordGroups) {
    for (const [id, context] of analysisRecordEntries(rows.contexts)) {
      this.#environment.inputs(context.environment.dependencies, id);
      this.#shared.inputs(context.sharedEnvironment.dependencies, id);
      for (const query of context.sharedEnvironment.queryIds)
        this.#queryContexts.add(query, id);
    }
    let count = 0;
    for (const [id, query] of analysisRecordEntries(rows.queries)) {
      this.#resolved.inputs(query.dependencies, id);
      this.#queryOwners.add(query.contextId, id);
      count++;
    }
    for (const [id, query] of analysisRecordEntries(rows.runtimeQueries)) {
      this.#runtime.inputs(query.dependencies, id);
      count++;
    }
    for (const [id, importer] of analysisRecordEntries(rows.importers)) {
      this.#imported.inputs(importer.dependencies, id);
      this.#contextImporters.add(importer.contextId, id);
      for (const query of importer.queryIds) {
        this.#contextQueries.add(importer.contextId, query);
        this.#queryImporters.add(query, id);
      }
    }
    currentProfile()?.metric(
      'snapshot.indexed-queries',
      ['invocation'],
      'calls',
      count,
    );
  }

  get bytes(): number {
    return (
      2048 +
      this.#environment.bytes +
      this.#shared.bytes +
      this.#resolved.bytes +
      this.#runtime.bytes +
      this.#imported.bytes +
      this.#queryOwners.bytes +
      this.#contextQueries.bytes +
      this.#contextImporters.bytes +
      this.#queryContexts.bytes +
      this.#queryImporters.bytes
    );
  }

  affected(
    changed: ReadonlySet<string>,
    resolution: Set<string>,
    semantic: Set<string>,
    dirty: AnalysisInvalidation,
  ): void {
    this.#environment.collect(changed, resolution);
    this.#shared.collect(changed, semantic);
    this.#resolved.collect(changed, dirty.resolutionDirty);
    // Runtime-only queries cannot dirty Native semantics.
    this.#runtime.collect(changed, dirty.runtimeResolutionDirty);
    this.#imported.collect(changed, dirty.semanticDirty);
  }

  queries(contexts: ReadonlySet<string>, dirty: AnalysisInvalidation): void {
    this.#contextQueries.collect(contexts, dirty.resolutionDirty);
  }

  consumers(contexts: Set<string>, dirty: AnalysisInvalidation): void {
    this.#queryContexts.collect(dirty.resolutionDirty, contexts);
    this.#queryImporters.collect(dirty.resolutionDirty, dirty.semanticDirty);
  }

  importers(contexts: ReadonlySet<string>, dirty: AnalysisInvalidation): void {
    this.#contextImporters.collect(contexts, dirty.semanticDirty);
  }

  invalidateContext(id: string, dirty: AnalysisInvalidation): void {
    this.#queryOwners.copy(id, dirty.resolutionDirty);
    this.#contextImporters.copy(id, dirty.semanticDirty);
  }
}

type StoredInvalidationPages =
  | readonly InvalidationPage[]
  | (() => readonly InvalidationPage[]);

const storedPages = new WeakMap<AnalysisSnapshot, StoredInvalidationPages>();

export function indexInvalidationPage(
  rows: SnapshotRecordGroups | (() => SnapshotRecordGroups),
  block: AnalysisBlockReference,
): InvalidationPage {
  const resident = residentAnalysis();
  if (!resident)
    return new InvalidationPage(typeof rows === 'function' ? rows() : rows);
  const key = JSON.stringify([
    'invalidation',
    block.kind,
    block.scope,
    block.digest,
    block.bytes,
  ]);
  const previous = resident.borrow<InvalidationPage>(key);
  if (previous) {
    currentProfile()?.metric(
      'snapshot.reused-query-index',
      ['invocation'],
      'calls',
      1,
    );
    return previous;
  }
  const page = new InvalidationPage(typeof rows === 'function' ? rows() : rows);
  resident.retain(key, page, page.bytes, [], 'index');
  return page;
}

export function bindInvalidationPages(
  snapshot: AnalysisSnapshot,
  pages: StoredInvalidationPages,
): void {
  storedPages.set(snapshot, pages);
}

/**
Derived exclusively from the selected forward records.
*/
export class AnalysisInvalidation {
  readonly #snapshot: AnalysisSnapshot | undefined;
  #pages?: readonly InvalidationPage[];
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
    if (changed.size > 0) this.#invalidate(changed);
    const importers =
      importerVersions ?? analysisRecordEntries(snapshot.importers);
    for (const [id, importer] of importers)
      if (
        inputs.observe(importer.filePath, 'content').expectedVersion !==
        importer.sourceVersion
      )
        this.syntaxDirty.add(id);
  }

  #indexes(): readonly InvalidationPage[] {
    if (this.#pages !== undefined) return this.#pages;
    const snapshot = this.#snapshot;
    if (!snapshot) return [];
    const bound = storedPages.get(snapshot);
    if (typeof bound === 'function') {
      const built = bound();
      storedPages.set(snapshot, built);
      this.#pages = built;
      return built;
    }
    this.#pages = bound ?? [new InvalidationPage(snapshot)];
    return this.#pages;
  }

  #invalidate(changed: ReadonlySet<string>): void {
    const pages = this.#indexes();
    const resolution = new Set<string>();
    const semantic = new Set<string>();
    for (const page of pages)
      page.affected(changed, resolution, semantic, this);
    for (const id of resolution) semantic.add(id);
    for (const page of pages) page.queries(resolution, this);
    // A query dirtied in one context can also serve another context.
    for (const page of pages) page.consumers(semantic, this);
    for (const page of pages) page.importers(semantic, this);
  }

  invalidateContext(id: string): void {
    this.contextDirty.add(id);
    for (const page of this.#indexes()) page.invalidateContext(id, this);
  }
}
