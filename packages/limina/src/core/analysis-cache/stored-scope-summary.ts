import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import type { AnalysisSnapshot, InputDependency } from './contracts';
import type {
  AnalysisBlockReference,
  SnapshotRecordGroups,
} from './snapshot-shards';

export interface StoredSourceScopeSummary {
  readonly scope: string;
  readonly keys: Readonly<
    Record<
      'contexts' | 'projects' | 'importers' | 'queries',
      ReadonlySet<string>
    >
  >;
  readonly members: readonly string[];
  readonly referencedInputs: readonly string[];
  readonly vueMembers: readonly string[];
  readonly vueReferencedInputs: readonly string[];
  readonly shardInputs: ReadonlySet<string>;
  readonly shardFiles: ReadonlySet<string>;
  readonly sourceConfigIds: readonly string[];
  readonly vueContextIds: readonly string[];
  readonly astroContextIds: readonly string[];
  readonly coverageIndexes?: readonly SourceConfigCoverageIndex[];
  readonly block?: AnalysisBlockReference;
}

export interface StoredSnapshotSummaries {
  readonly scopes: ReadonlyMap<string, StoredSourceScopeSummary>;
  readonly readBlockBytes: (digest: string) => Buffer | undefined;
  readonly sharedCoverageDigests?: ReadonlySet<string>;
}

const storedSummaries = new WeakMap<
  AnalysisSnapshot,
  StoredSnapshotSummaries
>();

export function registerStoredSourceScopeSummaries(
  snapshot: AnalysisSnapshot,
  summaries: ReadonlyMap<string, StoredSourceScopeSummary>,
  readBlockBytes: (digest: string) => Buffer | undefined,
  sharedCoverageDigests?: ReadonlySet<string>,
): void {
  if (summaries.size > 0 || (sharedCoverageDigests?.size ?? 0) > 0)
    storedSummaries.set(snapshot, {
      scopes: summaries,
      readBlockBytes,
      sharedCoverageDigests,
    });
}

export function storedSourceScopeSummaries(
  snapshot: AnalysisSnapshot | undefined,
): StoredSnapshotSummaries | undefined {
  return snapshot === undefined ? undefined : storedSummaries.get(snapshot);
}

function addInputs(
  target: Set<string>,
  dependencies: readonly InputDependency[],
): void {
  for (const dependency of dependencies) target.add(dependency.inputId);
}

function addIds(target: Set<string>, ids: readonly string[]): void {
  for (const id of ids) target.add(id);
}

/**
 * Captures the exact reachability closure of an already-validated stored `src`
 * shard while its decoded rows are resident during startup. Only strictly
 * self-contained scopes (no orphan importers, no orphan or cross-scope queries,
 * and all records owned by `scope`) qualify; all other scopes fall back to full
 * record traversal.
 */
export function summarizeStoredSourceScope(
  scope: string,
  rows: SnapshotRecordGroups,
  block?: AnalysisBlockReference,
): StoredSourceScopeSummary | undefined {
  const contextIds = new Set<string>();
  const sources = new Map<string, Set<string | null>>();
  const usedQueryIds = new Set<string>();
  const members = new Set<string>();
  const referencedInputs = new Set<string>();
  const coverageIndexes = new Set<SourceConfigCoverageIndex>();

  for (const [id, context] of Object.entries(rows.contexts)) {
    if (context.project.configPath !== scope) return undefined;
    contextIds.add(id);
    sources.set(id, new Set(Object.values(context.sources)));
    addIds(usedQueryIds, context.queryIds);
    addIds(usedQueryIds, context.sharedEnvironment.queryIds);
    addIds(members, context.native?.inventory.members ?? []);
    const nativeCoverage = context.native?.snapshot.coverageIndexes;
    if (nativeCoverage !== undefined) {
      for (const index of nativeCoverage) coverageIndexes.add(index);
    }
    addInputs(referencedInputs, context.dependencies);
    addInputs(referencedInputs, context.environment.dependencies);
    addInputs(referencedInputs, context.sharedEnvironment.dependencies);
  }
  const vueContextIds: string[] = [];
  const vueMembers = new Set<string>();
  const vueReferencedInputs = new Set<string>();
  for (const [id, vue] of Object.entries(rows.vueContexts)) {
    if (vue.project.configPath !== scope) return undefined;
    vueContextIds.push(id);
    addInputs(vueReferencedInputs, vue.dependencies);
    addInputs(vueReferencedInputs, vue.environment.dependencies);
    addIds(vueMembers, vue.members);
    for (const resolution of Object.values(vue.moduleResolutions)) {
      addInputs(vueReferencedInputs, resolution.dependencies);
    }
  }
  if (contextIds.size === 0 && vueContextIds.length === 0) return undefined;

  const projectIds = new Set<string>();
  for (const [id, project] of Object.entries(rows.projects)) {
    if (!contextIds.has(id)) return undefined;
    projectIds.add(id);
    addIds(members, project.members);
  }

  const importerIds = new Set<string>();
  for (const [id, importer] of Object.entries(rows.importers)) {
    if (
      !contextIds.has(importer.contextId) ||
      !sources.get(importer.contextId)?.has(id)
    )
      return undefined;
    importerIds.add(id);
    addIds(usedQueryIds, importer.queryIds);
    addInputs(referencedInputs, importer.dependencies);
  }

  const queryIds = new Set<string>();
  for (const [id, query] of Object.entries(rows.queries)) {
    if (!contextIds.has(query.contextId) || !usedQueryIds.has(id))
      return undefined;
    queryIds.add(id);
    addInputs(referencedInputs, query.dependencies);
  }
  if (usedQueryIds.size !== queryIds.size) return undefined;

  return {
    scope,
    keys: {
      contexts: contextIds,
      projects: projectIds,
      importers: importerIds,
      queries: queryIds,
    },
    members: [...members],
    referencedInputs: [...referencedInputs],
    vueMembers: [...vueMembers],
    vueReferencedInputs: [...vueReferencedInputs],
    shardInputs: new Set(Object.keys(rows.inputs)),
    shardFiles: new Set(Object.keys(rows.files)),
    sourceConfigIds: Object.keys(rows.sourceConfigs),
    vueContextIds,
    astroContextIds: Object.keys(rows.astroContexts),
    ...(coverageIndexes.size > 0 && {
      coverageIndexes: [...coverageIndexes],
    }),
    block,
  };
}
