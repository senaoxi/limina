import type {
  AstroMaterializedProject,
  AstroSemanticProject,
  AstroSemanticToolchain,
  ResolvedCheckerModuleName,
} from '#checkers';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { isPlainRecord } from '#utils/values';
import { astroContextIntegrity } from '../analysis-cache/astro-context-cache';
import type { AstroContextRecord } from '../analysis-cache/contracts';
import {
  type EpochInputReplay,
  EpochInputs,
} from '../analysis-cache/epoch-inputs';
import { previousAstroToolInputs } from '../analysis-cache/framework-execution-inputs';
import {
  type FrameworkTools,
  observeFrameworkTools,
  readFrameworkTools,
} from '../analysis-cache/framework-tools';
import { analysisHash } from '../analysis-cache/identity';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import type {
  FrameworkSemanticDependencyPreparation,
  PreparedDependencyFact,
} from '../framework-semantic/contracts';
import type { ImportRecord } from '../import-analysis/records';
import type { DeclarationEntry } from '../typescript-semantic/declaration-closure';
import type {
  AstroImportResolutionEntry,
  AstroPreparedFileBase,
  AstroProjectCacheSnapshot,
  AstroProjectSupportSnapshot,
  AstroRuntimeResolutionEntry,
  AstroSemanticCacheStore,
  AstroSupportFileCacheEntry,
} from './cache';

const PERSISTED_ASTRO_PAYLOAD_VERSION = 1;

interface PersistedAstroFileBase {
  readonly directSourceRecords: ImportRecord[];
  readonly entryFacts: PreparedDependencyFact[];
  readonly runtimeFacts?: PreparedDependencyFact[];
  readonly unmapped: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['unmapped'];
}

interface PersistedAstroSupportFile {
  readonly existsInProgram: boolean;
  readonly facts?: PreparedDependencyFact[];
  readonly isNonRootPhysicalTs: boolean;
}

interface PersistedAstroSupportSnapshot {
  readonly configPath: string;
  readonly environmentEntries: readonly DeclarationEntry[];
  readonly files: Readonly<Record<string, PersistedAstroSupportFile>>;
  readonly noResolve?: boolean;
}

type PersistedAstroRuntimeResolution =
  | {
      readonly kind: 'resolved';
      readonly resolutionMode: string;
      readonly target: ResolvedCheckerModuleName | null;
    }
  | {
      readonly kind: 'failed';
      readonly reason: string;
    };

interface PersistedAstroPayload {
  readonly version: typeof PERSISTED_ASTRO_PAYLOAD_VERSION;
  readonly programReads: {
    readonly defaultLibDir: string;
    readonly loadedFiles: readonly string[];
  };
  readonly bases: Readonly<Record<string, PersistedAstroFileBase>>;
  readonly supportSnapshot?: PersistedAstroSupportSnapshot;
  readonly runtimeResolutions: Readonly<
    Record<string, PersistedAstroRuntimeResolution>
  >;
  readonly importResolutions: Readonly<
    Record<string, AstroImportResolutionEntry['resolution']>
  >;
}

export interface AstroToolsMemoEntry {
  readonly tools: FrameworkTools;
  readonly reads: EpochInputs;
}

export function createPersistentAstroIdentity(options: {
  materialized: AstroMaterializedProject;
  toolchain: AstroSemanticToolchain;
}): string {
  const { materialized, toolchain } = options;
  return analysisHash({
    version: PERSISTED_ASTRO_PAYLOAD_VERSION,
    configPath: materialized.seed.configPath,
    packageRootDir: materialized.seed.packageRootDir,
    overlayGeneration: materialized.seed.overlayGeneration,
    projectFingerprint: materialized.seed.projectFingerprint,
    snapshot: materialized.snapshot,
    toolchainPaths: toolchain.paths,
    toolchainVersions: toolchain.versions,
  });
}

function isPersistedAstroPayload(
  value: unknown,
): value is PersistedAstroPayload {
  return (
    isPlainRecord(value) &&
    value.version === PERSISTED_ASTRO_PAYLOAD_VERSION &&
    isPlainRecord(value.programReads) &&
    typeof value.programReads.defaultLibDir === 'string' &&
    Array.isArray(value.programReads.loadedFiles) &&
    isPlainRecord(value.bases) &&
    isPlainRecord(value.runtimeResolutions) &&
    isPlainRecord(value.importResolutions) &&
    (value.supportSnapshot === undefined ||
      (isPlainRecord(value.supportSnapshot) &&
        typeof value.supportSnapshot.configPath === 'string' &&
        Array.isArray(value.supportSnapshot.environmentEntries) &&
        isPlainRecord(value.supportSnapshot.files)))
  );
}

function hydrateAstroCache(options: {
  cache: AstroSemanticCacheStore;
  payload: PersistedAstroPayload;
  projectId: string;
  validatedReads: EpochInputs;
}): void {
  const { cache, payload, projectId, validatedReads } = options;
  cache.setProgramReads(projectId, {
    defaultLibDir: payload.programReads.defaultLibDir,
    loadedFiles: new Set(payload.programReads.loadedFiles),
    reads: validatedReads,
  });
  for (const [filePath, entry] of Object.entries(payload.bases)) {
    const base: AstroPreparedFileBase = {
      directSourceRecords: entry.directSourceRecords,
      entryFacts: entry.entryFacts,
      reads: validatedReads,
      unmapped: entry.unmapped,
      ...(entry.runtimeFacts !== undefined && {
        runtimeFacts: entry.runtimeFacts,
        runtimeReads: validatedReads,
      }),
    };
    cache.setBase(projectId, filePath, base);
  }
  if (payload.supportSnapshot !== undefined) {
    const files = new Map<string, AstroSupportFileCacheEntry>();
    for (const [filePath, entry] of Object.entries(
      payload.supportSnapshot.files,
    )) {
      files.set(filePath, {
        existsInProgram: entry.existsInProgram,
        facts: entry.facts,
        isNonRootPhysicalTs: entry.isNonRootPhysicalTs,
        reads: validatedReads,
      });
    }
    const snapshot: AstroProjectSupportSnapshot = {
      configPath: payload.supportSnapshot.configPath,
      environmentEntries: payload.supportSnapshot.environmentEntries,
      environmentReads: validatedReads,
      files,
      noResolve: payload.supportSnapshot.noResolve,
    };
    cache.setSupportSnapshot(projectId, snapshot);
  }
  for (const [key, entry] of Object.entries(payload.runtimeResolutions)) {
    const runtimeEntry: AstroRuntimeResolutionEntry =
      entry.kind === 'resolved'
        ? {
            kind: 'resolved',
            reads: validatedReads,
            resolutionMode: entry.resolutionMode,
            target: entry.target,
          }
        : {
            kind: 'failed',
            reads: validatedReads,
            reason: entry.reason,
          };
    cache.setRuntimeResolution(projectId, key, runtimeEntry);
  }
  for (const [key, resolution] of Object.entries(payload.importResolutions)) {
    cache.setImportResolution(projectId, key, {
      reads: validatedReads,
      resolution,
    });
  }
}

export function tryRestorePersistedAstroProject(options: {
  analysisCache: NativeAnalysisCache;
  cache: AstroSemanticCacheStore;
  identity: string;
  project: AstroSemanticProject;
  record: AstroContextRecord;
  replay: EpochInputReplay;
}): AstroContextRecord | undefined {
  const { analysisCache, cache, identity, project, record, replay } = options;
  if (analysisCache.inputs.toolchainChanged) return undefined;
  if (record.identity !== identity) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.data);
  } catch {
    return undefined;
  }
  if (!isPersistedAstroPayload(parsed)) return undefined;
  const validatedReads = new EpochInputs(analysisCache.inputs);
  try {
    if (!validatedReads.validateSynchronous(record.reads, replay))
      return undefined;
  } catch {
    return undefined;
  }
  validatedReads.compact();
  hydrateAstroCache({
    cache,
    payload: parsed,
    projectId: project.seed.id,
    validatedReads,
  });
  analysisCache.astro.retain(record.configPath, record);
  return record;
}

function resolveAstroToolsMemo(
  packageRootDirectory: string,
  memo: Map<string, AstroToolsMemoEntry | null>,
  epoch: EpochInputs,
): AstroToolsMemoEntry | undefined {
  const root = normalizeAbsolutePath(packageRootDirectory);
  const existing = memo.get(root);
  if (existing !== undefined) {
    return existing !== null && existing.tools.isCurrent()
      ? existing
      : undefined;
  }
  const tools = readFrameworkTools('astro', root);
  if (tools === undefined || !tools.isCurrent()) {
    memo.set(root, null);
    return undefined;
  }
  const reads = new EpochInputs();
  try {
    reads.run(() =>
      observeFrameworkTools(tools, previousAstroToolInputs(epoch, root, tools)),
    );
  } catch {
    memo.set(root, null);
    return undefined;
  }
  const entry = { tools, reads };
  memo.set(root, entry);
  return entry;
}

function appendUniqueReads(
  target: EpochInputs,
  seen: Set<EpochInputs>,
  source: EpochInputs | undefined,
): void {
  if (source === undefined || seen.has(source)) return;
  seen.add(source);
  target.append(source);
}

function buildPersistedPayload(
  snapshot: AstroProjectCacheSnapshot,
): PersistedAstroPayload | undefined {
  if (snapshot.programReads === undefined) return undefined;
  const bases: Record<string, PersistedAstroFileBase> = {};
  for (const filePath of snapshot.bases
    .keys()
    .toArray()
    .sort(compareCodeUnits)) {
    const entry = snapshot.bases.get(filePath)!;
    bases[filePath] = {
      directSourceRecords: entry.directSourceRecords,
      entryFacts: entry.entryFacts,
      ...(entry.runtimeFacts !== undefined && {
        runtimeFacts: entry.runtimeFacts,
      }),
      unmapped: entry.unmapped,
    };
  }
  let supportSnapshot: PersistedAstroSupportSnapshot | undefined;
  if (snapshot.supportSnapshot !== undefined) {
    const files: Record<string, PersistedAstroSupportFile> = {};
    for (const filePath of snapshot.supportSnapshot.files
      .keys()
      .toArray()
      .sort(compareCodeUnits)) {
      const entry = snapshot.supportSnapshot.files.get(filePath)!;
      files[filePath] = {
        existsInProgram: entry.existsInProgram,
        ...(entry.facts !== undefined && { facts: entry.facts }),
        isNonRootPhysicalTs: entry.isNonRootPhysicalTs,
      };
    }
    supportSnapshot = {
      configPath: snapshot.supportSnapshot.configPath,
      environmentEntries: snapshot.supportSnapshot.environmentEntries,
      files,
      ...(snapshot.supportSnapshot.noResolve !== undefined && {
        noResolve: snapshot.supportSnapshot.noResolve,
      }),
    };
  }
  const runtimeResolutions: Record<string, PersistedAstroRuntimeResolution> =
    {};
  for (const key of snapshot.runtimeResolutions
    .keys()
    .toArray()
    .sort(compareCodeUnits)) {
    const entry = snapshot.runtimeResolutions.get(key)!;
    runtimeResolutions[key] =
      entry.kind === 'resolved'
        ? {
            kind: 'resolved',
            resolutionMode: entry.resolutionMode,
            target: entry.target,
          }
        : {
            kind: 'failed',
            reason: entry.reason,
          };
  }
  const importResolutions: Record<
    string,
    AstroImportResolutionEntry['resolution']
  > = {};
  for (const key of snapshot.importResolutions
    .keys()
    .toArray()
    .sort(compareCodeUnits)) {
    importResolutions[key] = snapshot.importResolutions.get(key)!.resolution;
  }
  return {
    version: PERSISTED_ASTRO_PAYLOAD_VERSION,
    programReads: {
      defaultLibDir: snapshot.programReads.defaultLibDir,
      loadedFiles: [...snapshot.programReads.loadedFiles].sort(
        compareCodeUnits,
      ),
    },
    bases,
    ...(supportSnapshot !== undefined && { supportSnapshot }),
    runtimeResolutions,
    importResolutions,
  };
}

export function capturePersistedAstroProject(options: {
  analysisCache: NativeAnalysisCache;
  cache: AstroSemanticCacheStore;
  identity: string;
  project: AstroSemanticProject;
  toolsMemo: Map<string, AstroToolsMemoEntry | null>;
}): AstroContextRecord | undefined {
  const { analysisCache, cache, identity, project, toolsMemo } = options;
  const snapshot = cache.getProjectSnapshot(project.seed.id);
  const payload = buildPersistedPayload(snapshot);
  if (payload === undefined) return undefined;
  const tools = resolveAstroToolsMemo(
    project.seed.packageRootDir,
    toolsMemo,
    analysisCache.epoch,
  );
  if (tools === undefined) return undefined;
  const combined = new EpochInputs(analysisCache.inputs);
  const seen = new Set<EpochInputs>();
  try {
    appendUniqueReads(combined, seen, tools.reads);
    appendUniqueReads(combined, seen, snapshot.programReads?.reads);
    for (const entry of snapshot.bases.values()) {
      appendUniqueReads(combined, seen, entry.reads);
      appendUniqueReads(combined, seen, entry.runtimeReads);
    }
    if (snapshot.supportSnapshot !== undefined) {
      appendUniqueReads(
        combined,
        seen,
        snapshot.supportSnapshot.environmentReads,
      );
      for (const entry of snapshot.supportSnapshot.files.values())
        appendUniqueReads(combined, seen, entry.reads);
    }
    for (const entry of snapshot.runtimeResolutions.values())
      appendUniqueReads(combined, seen, entry.reads);
    for (const entry of snapshot.importResolutions.values())
      appendUniqueReads(combined, seen, entry.reads);
  } catch {
    return undefined;
  }
  const reads = combined.snapshot({
    physicalOnly: true,
    sharePhysicalRecords: true,
  });
  if (
    reads === undefined ||
    reads.length === 0 ||
    reads.some((record) => record.descriptor.kind === 'glob')
  )
    return undefined;
  const configPath = normalizeAbsolutePath(project.seed.configPath);
  const data = JSON.stringify(payload);
  return {
    configPath,
    identity,
    data,
    reads,
    integrity: astroContextIntegrity(configPath, identity, data, reads),
  };
}
