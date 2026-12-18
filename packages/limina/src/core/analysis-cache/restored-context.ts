import { normalizeAbsolutePath } from '#utils/path';
import { clonePlainValue } from '#utils/values';
import { freezeNativeData } from '../../domain/analysis/native-evidence-freeze';
import type { ImportRecord } from '../import-analysis/records';
import type { TypeScriptSemanticDependencyContext } from '../typescript-semantic/contracts';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import type { FileDependencyFacts } from '../typescript-semantic/file-dependency-facts';
import { createTypeScriptResolutionIdentity } from '../typescript-semantic/identity';
import { nativeOccurrenceSpanKeys } from '../typescript-semantic/import-record';
import { isLiveNativeInventory } from '../typescript-semantic/native-context-inventory';
import { nativeFileRequest } from '../typescript-semantic/native-file-requests';
import type { ImporterRecord, NativeContextRecord } from './contracts';
import { retainContextExecutionInputs } from './execution-inputs';
import type { NativeAnalysisCache } from './native-cache';
import { nativeContextInputReceipt } from './native-context-input-receipt';
import { hasStoredImporterFacts, importerFact } from './semantic-state';

const EMPTY_RECORDS: readonly ImportRecord[] = Object.freeze([]);

const qualifiedRestorations =
  new WeakSet<TypeScriptSemanticDependencyContext>();

/**
 * Called after the current context has bound its compiler inventory and execution reads.
 */
export function retainQualifiedNativeContext(
  context: TypeScriptSemanticDependencyContext,
): void {
  if (
    context.nativeInventory !== undefined &&
    context.nativeEvidence !== undefined
  )
    qualifiedRestorations.add(context);
}

export function hasQualifiedNativeContext(
  context: TypeScriptSemanticDependencyContext,
): boolean {
  return (
    isLiveNativeInventory(context.nativeInventory) ||
    qualifiedRestorations.has(context)
  );
}

export function restoredDependencyContext(
  identity: string,
  context: NativeContextRecord,
  importers: Record<string, ImporterRecord>,
  cache: NativeAnalysisCache,
  options?: { readonly skipExecutionInputs?: boolean },
): TypeScriptSemanticDependencyContext {
  const facts = storedContextFacts(identity, context, importers, (file) =>
    cache.readFileDependencyFacts(file),
  );
  if (options?.skipExecutionInputs !== true)
    restoreExecutionInputs(context, facts.nativeEvidence, cache);
  if (context.complete) retainQualifiedNativeContext(facts);
  return facts;
}

/**
 * A reader for already bound records. Its caller qualifies any reused source.
 */
export function storedContextFacts(
  identity: string,
  context: NativeContextRecord,
  importers: Record<string, ImporterRecord>,
  readFileDependencyFacts?: (file: string) => FileDependencyFacts | undefined,
): TypeScriptSemanticDependencyContext {
  const evidence = restoredNativeEvidence(context);
  const restoredIdentity = restoredContextIdentity(identity, evidence);
  const importerFor = (file: string) => {
    const id = context.sources[normalizeAbsolutePath(file)];
    return id == null ? undefined : importers[id];
  };
  const spanIndices = new Map<
    string,
    Map<string, { fact: NativeDependencyFact; record: ImportRecord }>
  >();
  const spanIndexFor = (file: string) => {
    const normalized = normalizeAbsolutePath(file);
    let index = spanIndices.get(normalized);
    if (index !== undefined) return index;
    index = new Map();
    const importer = importerFor(normalized);
    if (importer !== undefined) {
      for (const occurrence of importer.occurrences) {
        const fact = importerFact(importer, occurrence);
        if (fact === undefined) continue;
        for (const spanKey of nativeOccurrenceSpanKeys(occurrence)) {
          if (!index.has(spanKey)) {
            index.set(spanKey, { fact, record: occurrence });
          }
        }
      }
    }
    spanIndices.set(normalized, index);
    return index;
  };
  const factFor = (record: ImportRecord) => {
    const fact = importerFact(importerFor(record.filePath), record);
    if (fact === undefined)
      throw new Error(
        'Restored native context lacks the requested occurrence.',
      );
    return restoredFact(fact, record, restoredIdentity);
  };
  const findFactFor = (
    record: ImportRecord,
  ): NativeDependencyFact | undefined => {
    const exact = importerFact(importerFor(record.filePath), record);
    if (exact !== undefined) {
      return restoredFact(exact, record, restoredIdentity);
    }
    const index = spanIndexFor(record.filePath);
    let found: NativeDependencyFact | undefined;
    for (const spanKey of nativeOccurrenceSpanKeys(record)) {
      const matched = index.get(spanKey);
      if (matched !== undefined) {
        found = restoredFact(matched.fact, matched.record, restoredIdentity);
        break;
      }
    }
    return found;
  };
  return {
    identity: restoredIdentity,
    nativeEvidence: evidence,
    nativeInventory:
      context.native === undefined
        ? undefined
        : freezeNativeData(context.native.inventory),
    ...(readFileDependencyFacts !== undefined && {
      getFileDependencyFacts: (file: string) =>
        readFileDependencyFacts(normalizeAbsolutePath(file)),
    }),
    getTypeEnvironmentEntries: () => clonePlainValue(context.typeEntries),
    readTypeEnvironmentEntries: () => context.typeEntries,
    getContributionFileNames: () => Object.keys(context.sources),
    hasSourceFile: (file) =>
      Object.hasOwn(context.sources, normalizeAbsolutePath(file)),
    getNativeFileRequests(file, access) {
      const importer = importerFor(file);
      if (importer === undefined) return [];
      const mode = hasStoredImporterFacts(importer) ? access : undefined;
      return importer.occurrences.map((record) =>
        nativeFileRequest(record, factFor(record), mode),
      );
    },
    getImportRecords: (file) =>
      clonePlainValue(importerFor(file)?.occurrences ?? []),
    readImportRecords: (file) =>
      importerFor(file)?.occurrences ?? EMPTY_RECORDS,
    getDependencyFact: (record) => clonePlainValue(factFor(record)),
    readDependencyFact: (record) => factFor(record),
    findDependencyFact: (record) => {
      const matched = findFactFor(record);
      return matched === undefined ? undefined : clonePlainValue(matched);
    },
    findReadonlyDependencyFact: (record) => findFactFor(record),
    resolveImportRecord: (record) =>
      clonePlainValue(factFor(record).resolution),
    readImportResolution: (record) => factFor(record).resolution,
  };
}

function restoredFact(
  fact: NativeDependencyFact,
  record: ImportRecord,
  identity: string,
): NativeDependencyFact {
  // Validated Native facts retain their observed context and resolution IDs.
  // A cache hit neither recollects nor upgrades the original qualification.
  if (fact.nativeEvidence !== undefined) return fact;
  return {
    ...fact,
    resolution: {
      ...fact.resolution,
      identity: createTypeScriptResolutionIdentity({
        contextIdentity: identity,
        importRecord: record,
        redirectedReferenceIdentity:
          fact.resolution.redirectedReferenceIdentity,
        resolutionMode: fact.resolution.resolutionMode,
      }),
    },
  };
}

function restoredNativeEvidence(
  context: NativeContextRecord,
): TypeScriptSemanticDependencyContext['nativeEvidence'] {
  if (!context.native) return undefined;
  const { snapshot, stagedOutput } = context.native;
  const hasBoundOutput =
    stagedOutput !== undefined &&
    nativeContextInputReceipt(snapshot) !== undefined;
  return freezeNativeData(hasBoundOutput ? { ...snapshot } : snapshot);
}
function restoredContextIdentity(
  identity: string,
  evidence: ReturnType<typeof restoredNativeEvidence>,
): string {
  return evidence === undefined ? identity : evidence.contexts[0]!.id;
}

function restoreExecutionInputs(
  context: NativeContextRecord,
  evidence: ReturnType<typeof restoredNativeEvidence>,
  cache: NativeAnalysisCache,
): void {
  if (context.native === undefined) return;
  const inputs = cache.epoch.selectRecords(context.native.discovery);
  if (inputs === undefined)
    throw new Error('Restored execution evidence is no longer current.');
  retainContextExecutionInputs(
    evidence,
    context.project.configPath,
    inputs,
    {
      cache,
      ids: context.queryIds,
      environment: context.environment.dependencies,
    },
    context.native.stagedOutput?.files,
  );
}
