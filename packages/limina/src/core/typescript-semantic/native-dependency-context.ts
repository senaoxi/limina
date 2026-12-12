import { normalizeAbsolutePath } from '#utils/path';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import {
  freezeOwnedImportRecord,
  type ImportRecord,
} from '../import-analysis/records';
import type {
  TypeScriptSemanticDependencyContext,
  TypeScriptSemanticResolution,
} from './contracts';
import type { DeclarationEntry } from './declaration-closure';
import type { NativeDependencyFact } from './dependency-fact';
import type {
  FileDependencyFacts,
  FileDependencyFactsReader,
} from './file-dependency-facts';
import {
  createImportRecordIdentity,
  nativeOccurrenceSpanKeys,
} from './import-record';
import {
  captureNativeContextInventory,
  type NativeContextInventory,
} from './native-context-inventory';
import {
  nativeFileRequest,
  type NativeFileRequest,
} from './native-file-requests';
import {
  NativeObservationAdapter,
  type NativeProgramObservationOptions,
} from './native-observation-adapter';
import { nativeProgramFacts } from './native-program-facts';
import {
  nativeProgramRecords,
  type NativeRequestRecord,
} from './native-program-records';

export interface NativeContextData {
  evidence: NativeEvidenceSnapshot;
  inventory: NativeContextInventory;
  records: readonly Pick<NativeRequestRecord, 'record'>[];
  facts: Map<string, NativeDependencyFact>;
  syntax: ReadonlyMap<string, FileDependencyFacts>;
}

const EMPTY_RECORDS: readonly ImportRecord[] = Object.freeze([]);

/**
 * Compiler lifetime ends after collection. The consumer receives only owned
 * records and frozen evidence; this context cannot initialize a TypeChecker.
 */
export class NativeDependencyContext
  implements TypeScriptSemanticDependencyContext
{
  readonly #records = new Map<string, readonly ImportRecord[]>();
  readonly #facts: Map<string, NativeDependencyFact>;
  readonly #fileSpanFacts = new Map<
    string,
    Map<string, NativeDependencyFact>
  >();
  readonly #files: Set<string>;
  readonly #typeEntries: readonly DeclarationEntry[];
  readonly #syntax: ReadonlyMap<string, FileDependencyFacts>;
  readonly identity: string;
  readonly nativeEvidence: NativeEvidenceSnapshot;
  readonly nativeInventory: NativeContextInventory;

  constructor(
    options:
      | NativeProgramObservationOptions
      | {
          context: NativeProgramObservationOptions['context'];
          captured: NativeContextData;
        },
    adapter?: NativeObservationAdapter,
    readSyntax?: FileDependencyFactsReader,
    composed?: NativeContextData,
  ) {
    const data =
      'captured' in options
        ? options.captured
        : (composed ??
          captureContextData(
            adapter ?? new NativeObservationAdapter(options),
            readSyntax,
          ));
    this.identity = options.context.id;
    this.nativeEvidence = data.evidence;
    this.#files = new Set(data.inventory.members);
    this.#typeEntries = typeEnvironmentEntries(data.evidence);
    this.#syntax = data.syntax;
    this.nativeInventory = data.inventory;
    this.#facts = data.facts;
    this.#registerRecords(data.records);
  }

  #registerRecords(entries: NativeContextData['records']): void {
    const grouped = new Map<string, ImportRecord[]>();
    for (const entry of entries) {
      const record = freezeOwnedImportRecord(entry.record);
      const records = grouped.get(record.filePath) ?? [];
      records.push(record);
      grouped.set(record.filePath, records);
    }
    for (const [filePath, records] of grouped) {
      this.#records.set(filePath, Object.freeze(records));
    }
  }

  #fact(record: ImportRecord): NativeDependencyFact {
    const fact = this.#facts.get(createImportRecordIdentity(record));
    if (fact === undefined)
      throw new Error('Occurrence was not observed in this Native context.');
    return fact;
  }

  #spanFactsForFile(
    file: string,
  ): ReadonlyMap<string, NativeDependencyFact> | undefined {
    const prior = this.#fileSpanFacts.get(file);
    if (prior !== undefined) return prior;
    const records = this.#records.get(file);
    if (records === undefined) return undefined;
    const index = new Map<string, NativeDependencyFact>();
    for (const record of records) {
      const fact = this.#facts.get(createImportRecordIdentity(record));
      if (fact === undefined) continue;
      for (const key of nativeOccurrenceSpanKeys(record)) {
        if (!index.has(key)) index.set(key, fact);
      }
    }
    this.#fileSpanFacts.set(file, index);
    return index;
  }

  #findFact(record: ImportRecord): NativeDependencyFact | undefined {
    const exact = this.#facts.get(createImportRecordIdentity(record));
    if (exact !== undefined) return exact;
    const keys = nativeOccurrenceSpanKeys(record);
    if (keys.length === 0) return undefined;
    const index = this.#spanFactsForFile(
      normalizeAbsolutePath(record.filePath),
    );
    for (const spanKey of keys) {
      const matched = index?.get(spanKey);
      if (matched !== undefined) return matched;
    }
    return undefined;
  }

  getNativeFileRequests(
    file: string,
    access?: 'borrow-owned',
  ): readonly NativeFileRequest[] {
    return (this.#records.get(normalizeAbsolutePath(file)) ?? []).map(
      (record) => nativeFileRequest(record, this.#fact(record), access),
    );
  }

  getImportRecords(file: string): readonly ImportRecord[] {
    return structuredClone(
      this.#records.get(normalizeAbsolutePath(file)) ?? EMPTY_RECORDS,
    );
  }

  readImportRecords(file: string): readonly ImportRecord[] {
    return this.#records.get(normalizeAbsolutePath(file)) ?? EMPTY_RECORDS;
  }

  getFileDependencyFacts(file: string): FileDependencyFacts | undefined {
    return structuredClone(this.#syntax.get(normalizeAbsolutePath(file)));
  }

  getDependencyFact(record: ImportRecord): NativeDependencyFact {
    return structuredClone(this.#fact(record));
  }

  readDependencyFact(record: ImportRecord): NativeDependencyFact {
    return this.#fact(record);
  }

  /**
   * Bounded cache capture shares the context's immutable occurrence data.
   */
  *getCapturedDependencyFacts(
    file: string,
  ): Iterable<readonly [ImportRecord, NativeDependencyFact]> {
    const records =
      this.#records.get(normalizeAbsolutePath(file)) ?? EMPTY_RECORDS;
    for (const record of records) yield [record, this.#fact(record)];
  }

  findDependencyFact(record: ImportRecord): NativeDependencyFact | undefined {
    const matched = this.#findFact(record);
    return matched === undefined ? undefined : structuredClone(matched);
  }

  findReadonlyDependencyFact(
    record: ImportRecord,
  ): NativeDependencyFact | undefined {
    return this.#findFact(record);
  }

  resolveImportRecord(record: ImportRecord): TypeScriptSemanticResolution {
    return structuredClone(this.#fact(record).resolution);
  }

  readImportResolution(record: ImportRecord): TypeScriptSemanticResolution {
    return this.#fact(record).resolution;
  }

  getContributionFileNames(): readonly string[] {
    return [...this.#files];
  }

  hasSourceFile(file: string): boolean {
    return this.#files.has(normalizeAbsolutePath(file));
  }

  getTypeEnvironmentEntries(): readonly DeclarationEntry[] {
    return structuredClone(this.#typeEntries);
  }

  readTypeEnvironmentEntries(): readonly DeclarationEntry[] {
    return this.#typeEntries;
  }

  dispose(): void {
    // No compiler, host or checker survives the constructor.
  }
}

function captureContextData(
  adapter: NativeObservationAdapter,
  readSyntax: FileDependencyFactsReader | undefined,
): NativeContextData {
  const records = nativeProgramRecords(adapter);
  const syntax =
    readSyntax === undefined ? new Map() : sourceSyntax(adapter, readSyntax);
  return {
    evidence: adapter.snapshot,
    inventory: captureNativeContextInventory(adapter, records, syntax),
    records,
    facts: nativeProgramFacts(adapter, records),
    syntax,
  };
}

function sourceSyntax(
  adapter: NativeObservationAdapter,
  read: FileDependencyFactsReader,
): ReadonlyMap<string, FileDependencyFacts> {
  const files = adapter.options.syntaxFiles;
  const sources =
    files === undefined
      ? adapter.program.getSourceFiles()
      : [...files]
          .map((file) => adapter.program.getSourceFile(file))
          .filter((source) => source !== undefined);
  return new Map(
    sources.map((source) => {
      const file = normalizeAbsolutePath(source.fileName);
      return [file, read(file, source.text, source)];
    }),
  );
}

function typeEnvironmentEntries(
  snapshot: NativeEvidenceSnapshot,
): readonly DeclarationEntry[] {
  const entries: DeclarationEntry[] = [];
  const requests = new Map(
    snapshot.requests.map((request) => [request.id, request]),
  );
  for (const resolution of snapshot.resolutions) {
    const request = requests.get(resolution.requestId)!;
    if (!isEnvironmentEntry(request, resolution)) continue;
    entries.push(
      Object.freeze({
        kind: 'type-environment',
        name: request.specifier,
        fileName: resolution.target!.lexicalPath,
      }),
    );
  }
  return Object.freeze(entries);
}

function isEnvironmentEntry(
  request: NativeEvidenceSnapshot['requests'][number],
  resolution: NativeEvidenceSnapshot['resolutions'][number],
): boolean {
  return request.sourceFile === null && resolution.target !== null;
}
