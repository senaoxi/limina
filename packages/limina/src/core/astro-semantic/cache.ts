import type { ResolvedCheckerModuleName } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import type { EpochInputs } from '../analysis-cache/epoch-inputs';
import { decideReferenceRequirement } from '../dependency-semantics';
import type {
  FrameworkSemanticDependencyPreparation,
  PreparedDependencyFact,
} from '../framework-semantic/contracts';
import type { ImportRecord } from '../import-analysis/records';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import {
  type DeclarationClosure,
  type DeclarationEntry,
  projectDeclarationClosure,
} from '../typescript-semantic/declaration-closure';
import { createImportRecordIdentity } from '../typescript-semantic/import-record';
import type { AstroSemanticResolution } from './resolution-types';

export interface AstroPreparedEntry {
  readonly preparation: FrameworkSemanticDependencyPreparation;
  readonly reads: EpochInputs;
}

export interface AstroPreparedFileBase {
  readonly directSourceRecords: ImportRecord[];
  readonly entryFacts: PreparedDependencyFact[];
  readonly reads: EpochInputs;
  readonly unmapped: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['unmapped'];
  runtimeFacts?: PreparedDependencyFact[];
  runtimeReads?: EpochInputs;
}

export interface AstroSupportFileCacheEntry {
  readonly existsInProgram: boolean;
  readonly facts?: PreparedDependencyFact[];
  factsByIdentity?: ReadonlyMap<string, PreparedDependencyFact>;
  readonly isNonRootPhysicalTs: boolean;
  readonly reads: EpochInputs;
  recordList?: readonly ImportRecord[];
}

export interface AstroProjectSupportSnapshot {
  readonly configPath: string;
  readonly environmentEntries: readonly DeclarationEntry[];
  readonly environmentReads: EpochInputs;
  readonly files: Map<string, AstroSupportFileCacheEntry>;
  readonly noResolve: boolean | undefined;
}

export type AstroRuntimeResolutionEntry =
  | {
      readonly kind: 'resolved';
      readonly reads: EpochInputs;
      readonly resolutionMode: string;
      readonly target: ResolvedCheckerModuleName | null;
    }
  | {
      readonly kind: 'failed';
      readonly reads: EpochInputs;
      readonly reason: string;
    };

export interface AstroProgramReadsEntry {
  readonly defaultLibDir: string;
  readonly loadedFiles: ReadonlySet<string>;
  readonly reads: EpochInputs;
}

export interface AstroImportResolutionEntry {
  readonly reads: EpochInputs;
  readonly resolution: Extract<AstroSemanticResolution, { kind: 'resolved' }>;
}

export interface AstroProjectCacheSnapshot {
  readonly bases: ReadonlyMap<string, AstroPreparedFileBase>;
  readonly importResolutions: ReadonlyMap<string, AstroImportResolutionEntry>;
  readonly programReads: AstroProgramReadsEntry | undefined;
  readonly runtimeResolutions: ReadonlyMap<string, AstroRuntimeResolutionEntry>;
  readonly supportSnapshot: AstroProjectSupportSnapshot | undefined;
}

export function astroRuntimeResolutionKey(record: ImportRecord): string {
  return JSON.stringify([
    normalizeAbsolutePath(record.filePath),
    record.domain,
    record.kind,
    record.specifier,
    record.locator.sourceStart,
    record.locator.sourceEnd,
    record.locator.occurrence,
  ]);
}

function getOrCreateProjectMap<T>(
  store: Map<string, Map<string, T>>,
  projectId: string,
): Map<string, T> {
  const existing = store.get(projectId);
  if (existing !== undefined) return existing;
  const created = new Map<string, T>();
  store.set(projectId, created);
  return created;
}

export class AstroSemanticCacheStore {
  readonly #prepared = new Map<string, Map<string, AstroPreparedEntry>>();
  readonly #bases = new Map<string, Map<string, AstroPreparedFileBase>>();
  readonly #supportSnapshots = new Map<string, AstroProjectSupportSnapshot>();
  readonly #runtimeResolutions = new Map<
    string,
    Map<string, AstroRuntimeResolutionEntry>
  >();
  readonly #importResolutions = new Map<
    string,
    Map<string, AstroImportResolutionEntry>
  >();
  readonly #programReads = new Map<string, AstroProgramReadsEntry>();

  getPrepared(
    projectId: string,
    cacheKey: string,
  ): AstroPreparedEntry | undefined {
    return this.#prepared.get(projectId)?.get(cacheKey);
  }

  setPrepared(
    projectId: string,
    cacheKey: string,
    entry: AstroPreparedEntry,
  ): void {
    getOrCreateProjectMap(this.#prepared, projectId).set(cacheKey, entry);
  }

  getBase(
    projectId: string,
    filePath: string,
  ): AstroPreparedFileBase | undefined {
    return this.#bases.get(projectId)?.get(normalizeAbsolutePath(filePath));
  }

  setBase(
    projectId: string,
    filePath: string,
    entry: AstroPreparedFileBase,
  ): void {
    getOrCreateProjectMap(this.#bases, projectId).set(
      normalizeAbsolutePath(filePath),
      entry,
    );
  }

  getSupportSnapshot(
    projectId: string,
  ): AstroProjectSupportSnapshot | undefined {
    return this.#supportSnapshots.get(projectId);
  }

  setSupportSnapshot(
    projectId: string,
    snapshot: AstroProjectSupportSnapshot,
  ): void {
    this.#supportSnapshots.set(projectId, snapshot);
  }

  getRuntimeResolution(
    projectId: string,
    key: string,
  ): AstroRuntimeResolutionEntry | undefined {
    return this.#runtimeResolutions.get(projectId)?.get(key);
  }

  setRuntimeResolution(
    projectId: string,
    key: string,
    entry: AstroRuntimeResolutionEntry,
  ): void {
    getOrCreateProjectMap(this.#runtimeResolutions, projectId).set(key, entry);
  }

  getProgramReads(projectId: string): AstroProgramReadsEntry | undefined {
    return this.#programReads.get(projectId);
  }

  setProgramReads(projectId: string, entry: AstroProgramReadsEntry): void {
    this.#programReads.set(projectId, entry);
  }

  getImportResolution(
    projectId: string,
    key: string,
  ): AstroImportResolutionEntry | undefined {
    return this.#importResolutions.get(projectId)?.get(key);
  }

  setImportResolution(
    projectId: string,
    key: string,
    entry: AstroImportResolutionEntry,
  ): void {
    getOrCreateProjectMap(this.#importResolutions, projectId).set(key, entry);
  }

  getProjectSnapshot(projectId: string): AstroProjectCacheSnapshot {
    return {
      bases: this.#bases.get(projectId) ?? new Map(),
      importResolutions: this.#importResolutions.get(projectId) ?? new Map(),
      programReads: this.#programReads.get(projectId),
      runtimeResolutions: this.#runtimeResolutions.get(projectId) ?? new Map(),
      supportSnapshot: this.#supportSnapshots.get(projectId),
    };
  }

  clear(): void {
    this.#prepared.clear();
    this.#bases.clear();
    this.#supportSnapshots.clear();
    this.#runtimeResolutions.clear();
    this.#importResolutions.clear();
    this.#programReads.clear();
  }
}

function getFactsByIdentity(
  facts: readonly PreparedDependencyFact[],
  cached?: AstroSupportFileCacheEntry,
): ReadonlyMap<string, PreparedDependencyFact> {
  if (cached?.factsByIdentity !== undefined) return cached.factsByIdentity;
  const indexed = new Map<string, PreparedDependencyFact>();
  for (const fact of facts) {
    const id = createImportRecordIdentity(fact.importRecord);
    if (!indexed.has(id)) indexed.set(id, fact);
  }
  if (cached !== undefined) cached.factsByIdentity = indexed;
  return indexed;
}

function replaySupportLookup(options: {
  boundary: WorkspaceSourceBoundary;
  entryByFile: ReadonlyMap<string, PreparedDependencyFact[]>;
  file: string;
  onMiss: () => void;
  snapshot: AstroProjectSupportSnapshot;
  visitedReads: Set<EpochInputs>;
}):
  | {
      cached?: AstroSupportFileCacheEntry;
      facts: PreparedDependencyFact[];
      records: readonly ImportRecord[];
    }
  | undefined {
  const entry = options.entryByFile.get(options.file);
  if (entry !== undefined) {
    return {
      facts: entry,
      records: entry.map((fact) => fact.importRecord),
    };
  }
  const normalized = normalizeAbsolutePath(options.file);
  const cached =
    options.snapshot.files.get(options.file) ??
    options.snapshot.files.get(normalized);
  if (cached === undefined) {
    options.onMiss();
    return undefined;
  }
  options.visitedReads.add(cached.reads);
  if (!cached.existsInProgram) return undefined;
  const isSupport =
    cached.isNonRootPhysicalTs &&
    (isDeclarationFile(options.file) || !options.boundary.has(options.file));
  if (!isSupport) return { facts: [], records: [] };
  if (cached.facts === undefined) {
    options.onMiss();
    return undefined;
  }
  cached.recordList ??= cached.facts.map((fact) => fact.importRecord);
  return { cached, facts: cached.facts, records: cached.recordList };
}

export function replayAstroSupportContributions(options: {
  boundary: WorkspaceSourceBoundary;
  entryFacts: readonly PreparedDependencyFact[];
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  snapshot: AstroProjectSupportSnapshot;
}):
  | {
      closure: DeclarationClosure;
      facts: PreparedDependencyFact[];
      reads: EpochInputs[];
    }
  | undefined {
  const entryByFile = Map.groupBy(
    options.entryFacts,
    (fact) => fact.importRecord.filePath,
  );
  const entryFiles = new Set(entryByFile.keys());
  const resolvedByFile = new Map<
    string,
    | {
        cached?: AstroSupportFileCacheEntry;
        facts: PreparedDependencyFact[];
        records: readonly ImportRecord[];
      }
    | undefined
  >();
  const factIndexByFile = new Map<
    string,
    ReadonlyMap<string, PreparedDependencyFact>
  >();
  const visitedReads = new Set<EpochInputs>([
    options.snapshot.environmentReads,
  ]);
  let isMissed = false;
  const lookup = (file: string) => {
    if (resolvedByFile.has(file)) return resolvedByFile.get(file);
    const resolved = replaySupportLookup({
      boundary: options.boundary,
      entryByFile,
      file,
      onMiss: () => {
        isMissed = true;
      },
      snapshot: options.snapshot,
      visitedReads,
    });
    resolvedByFile.set(file, resolved);
    return resolved;
  };
  const lookupFact = (record: ImportRecord): PreparedDependencyFact => {
    const file = record.filePath;
    let index = factIndexByFile.get(file);
    if (index === undefined) {
      const resolved = lookup(file)!;
      index = getFactsByIdentity(resolved.facts, resolved.cached);
      factIndexByFile.set(file, index);
    }
    return index.get(createImportRecordIdentity(record))!;
  };
  const closure = projectDeclarationClosure({
    configPath: options.snapshot.configPath,
    entries: [
      ...[...entryFiles].map((fileName) => ({
        kind: 'root' as const,
        fileName,
      })),
      ...options.snapshot.environmentEntries,
    ],
    noResolve: options.snapshot.noResolve,
    boundary: options.boundary,
    managedOutputLookup: options.managedOutputLookup,
    records: (file) => lookup(file)?.records,
    fact: (record) => {
      const fact = lookupFact(record);
      const decision = decideReferenceRequirement(fact);
      return {
        ...fact,
        referenceRequirement:
          decision.state === 'decided' ? decision.value : null,
      };
    },
  });
  return isMissed
    ? undefined
    : {
        closure,
        facts: closure.records
          .filter((record) => !entryFiles.has(record.filePath))
          .map(lookupFact),
        reads: [...visitedReads],
      };
}
