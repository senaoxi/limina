import type { ImportRecord } from '../import-analysis/records';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import type { ImporterRecord } from './contracts';

export function occurrenceKey(record: ImportRecord): string {
  return JSON.stringify([
    record.domain,
    record.compilerRequest,
    record.kind,
    record.specifier,
    [
      record.locator.occurrence,
      record.locator.sourceStart,
      record.locator.sourceEnd,
    ],
    record.configurationSource === undefined
      ? null
      : [
          record.configurationSource.configPath,
          record.configurationSource.option,
          record.configurationSource.resolutionMode,
        ],
  ]);
}

// A decoded row owns both sides of the join. A replacement row can reuse
// the same occurrences with different facts, so neither side alone is a key.
const storedFacts = new WeakMap<
  ImporterRecord,
  ReadonlyMap<ImportRecord, NativeDependencyFact>
>();

function isFrozenOccurrence(record: ImportRecord): boolean {
  return (
    Object.isFrozen(record) &&
    Object.isFrozen(record.locator) &&
    Object.isFrozen(record.compilerRequest) &&
    Object.isFrozen(record.configurationSource)
  );
}

export function indexStoredImporterFacts(importer: ImporterRecord): void {
  if (
    importer.occurrences.length === 0 ||
    !Object.isFrozen(importer) ||
    !Object.isFrozen(importer.facts) ||
    !Object.isFrozen(importer.occurrences)
  )
    return;
  const facts = new Map<ImportRecord, NativeDependencyFact>();
  for (const record of importer.occurrences) {
    if (!isFrozenOccurrence(record)) return;
    const fact = importer.facts[occurrenceKey(record)];
    if (fact === undefined) return;
    facts.set(record, fact);
  }
  storedFacts.set(importer, facts);
}

export function hasStoredImporterFacts(importer: ImporterRecord): boolean {
  return storedFacts.has(importer);
}

export function hasAllOccurrenceFacts(importer: ImporterRecord): boolean {
  return (
    hasStoredImporterFacts(importer) ||
    importer.occurrences.every(
      (record) => importer.facts[occurrenceKey(record)] !== undefined,
    )
  );
}

export function importerFact(
  importer: ImporterRecord | undefined,
  record: ImportRecord,
): NativeDependencyFact | undefined {
  return importer === undefined
    ? undefined
    : (storedFacts.get(importer)?.get(record) ??
        importer.facts[occurrenceKey(record)]);
}
