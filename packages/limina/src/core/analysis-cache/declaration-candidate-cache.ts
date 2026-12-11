import { isDeepStrictEqual } from 'node:util';
import { readAnalysisRecord } from './analysis-record-origin';
import type {
  AnalysisSnapshot,
  DeclarationCandidateRecord,
  DiscoveryRecord,
} from './contracts';
import { analysisHash } from './identity';

export function declarationCandidateIntegrity(
  sourceConfig: string,
  generatedConfig: string,
  identity: string,
  data: string,
  reads: readonly DiscoveryRecord[],
): string {
  return analysisHash([
    sourceConfig,
    generatedConfig,
    identity,
    data,
    reads.map(({ key, path, version, binding }) => [
      key,
      path,
      version,
      binding,
    ]),
  ]);
}

export function hasValidDeclarationCandidateIntegrity(
  record: DeclarationCandidateRecord,
): boolean {
  return (
    record.reads.length > 0 &&
    record.integrity ===
      declarationCandidateIntegrity(
        record.sourceConfig,
        record.generatedConfig,
        record.identity,
        record.data,
        record.reads,
      )
  );
}

/**
 * Invocation-scoped TypeScript declaration-candidate observation cache bound to
 * `AnalysisSnapshot.declarationCandidates`. Retains prior stored records by
 * reference when unchanged so zero-edit runs remain `snapshot-unchanged`.
 */
export class DeclarationCandidateCache {
  readonly #previous: AnalysisSnapshot | undefined;
  readonly #records: Record<string, DeclarationCandidateRecord> = {};
  readonly #invalidatedSources = new Set<string>();

  constructor(previous: AnalysisSnapshot | undefined) {
    this.#previous = previous;
  }

  readPrevious(
    generatedConfig: string,
    sourceConfig: string,
  ): DeclarationCandidateRecord | undefined {
    if (this.#invalidatedSources.has(sourceConfig)) return undefined;
    const record = readAnalysisRecord(
      this.#previous?.declarationCandidates,
      generatedConfig,
    );
    if (record === undefined) return undefined;
    return record.generatedConfig === generatedConfig &&
      record.sourceConfig === sourceConfig &&
      hasValidDeclarationCandidateIntegrity(record)
      ? record
      : undefined;
  }

  retain(generatedConfig: string, record: DeclarationCandidateRecord): void {
    if (this.#invalidatedSources.has(record.sourceConfig)) return;
    const previous = readAnalysisRecord(
      this.#previous?.declarationCandidates,
      generatedConfig,
    );
    this.#records[generatedConfig] =
      previous !== undefined &&
      (previous === record || isDeepStrictEqual(previous, record))
        ? previous
        : record;
  }

  invalidateSource(sourceConfig: string): void {
    this.#invalidatedSources.add(sourceConfig);
    for (const [generatedConfig, record] of Object.entries(this.#records)) {
      if (record.sourceConfig === sourceConfig) {
        delete this.#records[generatedConfig];
      }
    }
  }

  snapshotRecords(): Record<string, DeclarationCandidateRecord> {
    return this.#records;
  }
}
