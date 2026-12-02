import type {
  AnalysisSnapshot,
  ImporterSourceVersion,
  StoredSnapshotStartup,
} from './contracts';
import { analysisRecordEntries } from './record-iteration';
import type { SnapshotRecordGroups } from './snapshot-shards';
import type { VueContextRecord } from './vue-contracts';

export class SnapshotStartupRecords {
  readonly vueToolCandidates: Set<string> = new Set();
  readonly importerVersions: ImporterSourceVersion[] = [];
  readonly vueModuleContexts: Map<string, string> = new Map();

  collect(
    rows: SnapshotRecordGroups,
    ledger?: AnalysisSnapshot['inputs'],
  ): void {
    for (const [id, { filePath, sourceVersion }] of Object.entries(
      rows.importers,
    ))
      this.importerVersions.push([id, { filePath, sourceVersion }]);
    this.collectVue(Object.entries(rows.vueContexts), ledger);
  }

  collectVue(
    contexts: Iterable<readonly [string, VueContextRecord]>,
    ledger?: AnalysisSnapshot['inputs'],
  ): void {
    for (const [id, record] of contexts) {
      this.vueModuleContexts.set(record.moduleContextId, id);
      for (const { inputId } of record.dependencies)
        if (
          ledger === undefined ||
          !Object.hasOwn(ledger, inputId) ||
          ledger[inputId]!.kind === 'bytes'
        )
          this.vueToolCandidates.add(inputId);
    }
  }
}

export function refreshStoredStartup(
  snapshot: AnalysisSnapshot,
  importerVersions: StoredSnapshotStartup['importerVersions'],
): StoredSnapshotStartup {
  const vue = new SnapshotStartupRecords();
  vue.collectVue(analysisRecordEntries(snapshot.vueContexts));
  return {
    snapshot,
    importerVersions,
    vueToolCandidates: vue.vueToolCandidates,
    vueModuleContexts: vue.vueModuleContexts,
  };
}
