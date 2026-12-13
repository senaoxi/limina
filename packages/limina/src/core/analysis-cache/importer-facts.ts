import type { ImporterRecord } from './contracts';
import { hasAllOccurrenceFacts } from './semantic-state';

export function isCompleteImporter(importer: ImporterRecord): boolean {
  return importer.coverage === 'complete' && hasAllOccurrenceFacts(importer);
}
