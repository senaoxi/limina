import type { ResolvedCheckerModuleName } from '#checkers';
import { clonePlainValue } from '#utils/values';
import { isFrameworkRuntimeCandidate } from '../framework-semantic/runtime-dependencies';
import type {
  ImportRecord,
  ImportRecordKind,
} from '../import-analysis/records';
import { encodeData } from './data-codec';
import { analysisHash } from './identity';
import { occurrenceKey } from './semantic-state';
import type {
  VueContextRecord,
  VueQueryKind,
  VueQueryResults,
} from './vue-contracts';
import type { VueAnalysisMemo } from './vue-memo';

export function vueQueryKey(kind: VueQueryKind, request: unknown): string {
  return analysisHash(encodeData([kind, request]));
}

export function hasVueOccurrenceResolution(record: ImportRecord): boolean {
  return (
    record.kind !== 'environment-pragma' && record.kind !== 'jsx-import-source'
  );
}

function compilerRecordMatchKey(record: ImportRecord): string {
  return `${record.specifier}\0${record.locator.sourceStart}\0${record.locator.sourceEnd}`;
}

const compilerRecordIndexes = new WeakMap<
  readonly ImportRecord[],
  ReadonlyMap<string, ImportRecord | null>
>();

function indexCompilerSourceRecords(
  compilerRecords: readonly ImportRecord[],
): ReadonlyMap<string, ImportRecord | null> {
  const cached = compilerRecordIndexes.get(compilerRecords);
  if (cached !== undefined) return cached;
  const index = new Map<string, ImportRecord | null>();
  for (const record of compilerRecords) {
    if (
      record.compilerRequest === undefined ||
      record.locator.sourceStart < 0 ||
      record.configurationSource !== undefined
    )
      continue;
    const key = compilerRecordMatchKey(record);
    index.set(key, index.has(key) ? null : record);
  }
  compilerRecordIndexes.set(compilerRecords, index);
  return index;
}

export function matchCompilerSourceRecord(
  compilerRecords: readonly ImportRecord[],
  record: ImportRecord,
): ImportRecord | undefined {
  return record.compilerRequest !== undefined ||
    record.configurationSource !== undefined ||
    isFrameworkRuntimeCandidate(record)
    ? undefined
    : (indexCompilerSourceRecords(compilerRecords).get(
        compilerRecordMatchKey(record),
      ) ?? undefined);
}

export function physicalCompilerSourceRecords(
  compilerRecords: readonly ImportRecord[],
): ImportRecord[] {
  return compilerRecords
    .filter(
      (record) =>
        record.locator.sourceStart >= 0 &&
        record.configurationSource === undefined,
    )
    .map((record) => ({
      domain: record.domain,
      filePath: record.filePath,
      kind: record.kind,
      line: record.line,
      locator: { ...record.locator },
      specifier: record.specifier,
    }));
}

export function encodeCompilerSourceSyntax(
  compilerRecords: readonly ImportRecord[],
  syntaxRecords: ImportRecord[],
): VueQueryResults['runtime-source-syntax'] {
  const physical = physicalCompilerSourceRecords(compilerRecords);
  if (physical.length !== syntaxRecords.length)
    return { mode: 'explicit', records: syntaxRecords };
  const overrides: [number, ImportRecordKind, number][] = [];
  for (const [index, left] of physical.entries()) {
    const right = syntaxRecords[index]!;
    if (
      left.domain !== right.domain ||
      left.filePath !== right.filePath ||
      left.line !== right.line ||
      left.specifier !== right.specifier ||
      left.locator.sourceStart !== right.locator.sourceStart ||
      left.locator.sourceEnd !== right.locator.sourceEnd ||
      right.configurationSource !== undefined
    ) {
      return { mode: 'explicit', records: syntaxRecords };
    }
    if (
      left.kind !== right.kind ||
      left.locator.occurrence !== right.locator.occurrence
    ) {
      overrides.push([index, right.kind, right.locator.occurrence]);
    }
  }
  return overrides.length === 0
    ? { mode: 'compiler-source' }
    : { mode: 'compiler-source', overrides };
}

export function applyCompilerSourceSyntax(
  compilerRecords: readonly ImportRecord[],
  syntax: Extract<
    VueQueryResults['runtime-source-syntax'],
    { mode: 'compiler-source' }
  >,
): ImportRecord[] {
  const records = physicalCompilerSourceRecords(compilerRecords);
  if (syntax.overrides !== undefined) {
    for (const [index, kind, occurrence] of syntax.overrides) {
      const target = records[index];
      if (target === undefined) continue;
      target.kind = kind;
      target.locator.occurrence = occurrence;
    }
  }
  return records;
}

export function vueResolutionRequest(
  record: ImportRecord,
  occurrence: string = occurrenceKey(record),
): readonly unknown[] {
  return [record.filePath, record.line, occurrence];
}

export function vueObservationRequest(
  record: ImportRecord,
  target: ResolvedCheckerModuleName | null,
  occurrence: string = occurrenceKey(record),
): readonly unknown[] {
  const targetIdentity =
    target === null
      ? null
      : [
          target.resolvedFileName,
          target.resolvedBy,
          target.isExternalLibraryImport,
        ];
  return [record.filePath, occurrence, targetIdentity];
}

export interface VueGraphOccurrence {
  resolution: VueQueryResults['resolution'];
  observation?: VueQueryResults['dependency-observation'];
}

export interface VueSupportFileIndex
  extends Pick<ReadonlyMap<string, readonly ImportRecord[]>, 'has' | 'get'> {
  isCurrent(): boolean;
  read?(file: string): readonly ImportRecord[] | undefined;
}

export interface VueGraphFactReader {
  occurrence(record: ImportRecord): VueGraphOccurrence | undefined;
  runtimeOccurrence(record: ImportRecord): VueGraphOccurrence | undefined;
  source(file: string): ImportRecord[] | undefined;
  readSource?(file: string): readonly ImportRecord[] | undefined;
  runtimeSource(file: string): ImportRecord[] | undefined;
  support(): VueSupportFileIndex | undefined;
}

interface BoundOccurrence {
  resolutionKey: string;
  resolutionRecord: VueContextRecord['queries'][string];
  observationKey?: string;
}

/** Wire lookups are bound to the exact compiler occurrence and resolved target.
 * Each graph collection still classifies the current runtime file and owns its outputs. */
export class VueGraphFacts {
  readonly #bindings = new Map<string, BoundOccurrence>();
  readonly #compilerIndexes = new Map<
    string,
    ReadonlyMap<string, ImportRecord | null> | null
  >();

  readonly #context: VueContextRecord;
  readonly #memo: VueAnalysisMemo;
  readonly #supportKey = vueQueryKey('support-inputs', []);
  readonly #supportFiles = new WeakMap<
    VueQueryResults['support-inputs'],
    ReadonlyMap<string, readonly ImportRecord[]>
  >();

  constructor(context: VueContextRecord, memo: VueAnalysisMemo) {
    this.#context = context;
    this.#memo = memo;
  }

  #readCompilerSource(file: string): readonly ImportRecord[] | undefined {
    const key = vueQueryKey('compiler-source', [file]);
    return this.#memo.read('compiler-source', this.#context.queries[key]);
  }

  #compilerIndex(
    file: string,
  ): ReadonlyMap<string, ImportRecord | null> | null {
    const cached = this.#compilerIndexes.get(file);
    if (cached !== undefined) return cached;
    const records = this.#readCompilerSource(file);
    const indexed =
      records === undefined ? null : indexCompilerSourceRecords(records);
    this.#compilerIndexes.set(file, indexed);
    return indexed;
  }

  source(file: string): ImportRecord[] | undefined {
    const key = vueQueryKey('compiler-source', [file]);
    return this.#memo.decode('compiler-source', this.#context.queries[key]);
  }

  readSource(file: string): readonly ImportRecord[] | undefined {
    return this.#readCompilerSource(file);
  }

  runtimeSource(file: string): ImportRecord[] | undefined {
    const key = vueQueryKey('runtime-source-syntax', [file]);
    const syntax = this.#memo.read(
      'runtime-source-syntax',
      this.#context.queries[key],
    );
    if (syntax === undefined) return undefined;
    if (syntax.mode === 'explicit') return structuredClone(syntax.records);
    const compiler = this.#readCompilerSource(file);
    return compiler === undefined
      ? undefined
      : applyCompilerSourceSyntax(compiler, syntax);
  }

  readRuntime(record: ImportRecord): VueGraphOccurrence | undefined {
    if (
      record.compilerRequest !== undefined ||
      record.configurationSource !== undefined ||
      isFrameworkRuntimeCandidate(record) ||
      !hasVueOccurrenceResolution(record)
    )
      return undefined;
    const matched =
      this.#compilerIndex(record.filePath)?.get(
        compilerRecordMatchKey(record),
      ) ?? undefined;
    return this.read(matched ?? record);
  }

  support(isCurrent: () => boolean): ReturnType<VueGraphFactReader['support']> {
    const inventory = this.#memo.read(
      'support-inputs',
      this.#context.queries[this.#supportKey],
    );
    if (inventory === undefined) return undefined;
    const files =
      this.#supportFiles.get(inventory) ??
      new Map(inventory.map((input) => [input.filePath, input.records]));
    this.#supportFiles.set(inventory, files);
    return Object.freeze({
      isCurrent,
      has: (file: string) => isCurrent() && files.has(file),
      get: (file: string) =>
        isCurrent() ? clonePlainValue(files.get(file)) : undefined,
      read: (file: string) => (isCurrent() ? files.get(file) : undefined),
    });
  }

  read(record: ImportRecord): VueGraphOccurrence | undefined {
    if (!hasVueOccurrenceResolution(record)) return undefined;
    const occurrence = occurrenceKey(record);
    const request = vueResolutionRequest(record, occurrence);
    const key = JSON.stringify(request);
    const previous = this.#bindings.get(key);
    const queries = this.#context.queries;
    const resolutionKey =
      previous?.resolutionKey ?? vueQueryKey('resolution', request);
    const resolutionRecord = queries[resolutionKey];
    const resolution = this.#memo.read('resolution', resolutionRecord);
    if (resolution === undefined) return undefined;
    let binding = previous;
    if (
      binding === undefined ||
      binding.resolutionRecord !== resolutionRecord
    ) {
      binding = {
        resolutionKey,
        resolutionRecord,
        observationKey:
          resolution.target === null
            ? undefined
            : vueQueryKey(
                'dependency-observation',
                vueObservationRequest(record, resolution.target, occurrence),
              ),
      };
      this.#bindings.set(key, binding);
    }
    return {
      resolution,
      observation:
        binding.observationKey === undefined
          ? undefined
          : this.#memo.read(
              'dependency-observation',
              queries[binding.observationKey],
            ),
    };
  }
}
