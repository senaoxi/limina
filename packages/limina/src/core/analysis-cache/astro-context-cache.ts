import { isDeepStrictEqual } from 'node:util';
import { readAnalysisRecord } from './analysis-record-origin';
import type {
  AnalysisSnapshot,
  AstroContextRecord,
  DiscoveryRecord,
} from './contracts';
import { analysisHash } from './identity';

export function astroContextIntegrity(
  configPath: string,
  identity: string,
  data: string,
  reads: readonly DiscoveryRecord[],
): string {
  return analysisHash([
    configPath,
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

export function hasValidAstroContextIntegrity(
  record: AstroContextRecord,
): boolean {
  return (
    record.reads.length > 0 &&
    record.integrity ===
      astroContextIntegrity(
        record.configPath,
        record.identity,
        record.data,
        record.reads,
      )
  );
}

/**
 * Invocation-scoped Astro semantic context cache bound to `AnalysisSnapshot.astroContexts`.
 * Preserves prior stored records by reference when unchanged so zero-edit runs remain
 * `snapshot-unchanged`.
 */
export class AstroContextCache {
  readonly #previous: AnalysisSnapshot | undefined;
  readonly #records: Record<string, AstroContextRecord> = {};
  readonly #invalidated = new Set<string>();
  readonly #collectors = new Set<() => void>();

  constructor(previous: AnalysisSnapshot | undefined) {
    this.#previous = previous;
  }

  registerCollector(collect: () => void): () => void {
    this.#collectors.add(collect);
    return () => {
      this.#collectors.delete(collect);
    };
  }

  flush(): void {
    for (const collect of this.#collectors) collect();
  }

  readCandidate(configPath: string): AstroContextRecord | undefined {
    if (this.#invalidated.has(configPath)) return undefined;
    const record =
      this.#records[configPath] ??
      readAnalysisRecord(this.#previous?.astroContexts, configPath);
    if (record === undefined) return undefined;
    return record.configPath === configPath &&
      hasValidAstroContextIntegrity(record)
      ? record
      : undefined;
  }

  retain(configPath: string, record: AstroContextRecord): void {
    if (this.#invalidated.has(configPath)) return;
    const previous = readAnalysisRecord(
      this.#previous?.astroContexts,
      configPath,
    );
    this.#records[configPath] =
      previous !== undefined &&
      (previous === record || isDeepStrictEqual(previous, record))
        ? previous
        : record;
  }

  invalidate(configPath: string): void {
    this.#invalidated.add(configPath);
    delete this.#records[configPath];
  }

  snapshotRecords(): Record<string, AstroContextRecord> {
    this.flush();
    return this.#records;
  }
}
