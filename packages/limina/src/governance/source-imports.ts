import { createHash } from 'node:crypto';
import type { ResourceImportFact } from '../core/facts/resource';
import type { SourceProjectFacts } from '../core/facts/source-projects';
import type { ImportRecord } from '../core/import-analysis/records';

// Both execution paths qualify and evaluate authority against the same
// projection. Preserve occurrence order and attach resources by object identity
// before crossing IPC. Compiler evidence and provider state stay with Core.
export interface SourceImportInput {
  readonly importRecord: ImportRecord;
  readonly resolvedFilePath: string | null;
  readonly resources?: readonly ResourceImportFact[];
}

export function projectSourceImports(
  facts: SourceProjectFacts,
): SourceImportInput[] {
  const inputs: SourceImportInput[] = [];
  for (const group of [
    facts.runtime.dependencies,
    facts.runtime.observations,
  ]) {
    for (const dependency of group) {
      if (!('importRecord' in dependency)) continue;
      inputs.push({
        importRecord: dependency.importRecord,
        resolvedFilePath:
          'resolvedFilePath' in dependency ? dependency.resolvedFilePath : null,
        resources: facts.resources.get(dependency),
      });
    }
  }
  return inputs;
}

export function sourceImportDigest(
  imports: readonly SourceImportInput[],
): string {
  // Ordered, plain data only. A changed resolution or missing physical resource
  // changes this evidence even when the importer has identical bytes.
  return createHash('sha256').update(JSON.stringify(imports)).digest('hex');
}
