import { workflowMode } from '#utils/workflow-mode';
import type {
  AnalysisSnapshot,
  ImporterSourceVersion,
  StoredSnapshotStartup,
} from './contracts';
import { analysisRecordEntries } from './record-iteration';
import type { SnapshotRecordGroups } from './snapshot-shards';
import { storedHashIndex, type StoredHashIndex } from './stored-key-index';
import type { VueContextRecord } from './vue-contracts';

type Version = ImporterSourceVersion[1];

function orderedVersions(
  ids: string[] | StoredHashIndex,
  versions: readonly Version[],
): Iterable<ImporterSourceVersion> {
  return Object.freeze({
    *[Symbol.iterator](): IterableIterator<ImporterSourceVersion> {
      for (const [offset, version] of versions.entries())
        yield [Array.isArray(ids) ? ids[offset]! : ids.key(offset), version];
    },
  });
}

export class SnapshotStartupRecords {
  readonly #ids: string[] = [];
  readonly #versions: Version[] = [];
  readonly #files = new Map<string, Map<string, Version>>();
  readonly #legacy: ImporterSourceVersion[] | undefined =
    workflowMode() === 'active' ? undefined : [];
  readonly vueToolCandidates: Set<string> = new Set();
  readonly importerVersions: Iterable<ImporterSourceVersion> =
    this.#legacy ?? orderedVersions(this.#ids, this.#versions);
  readonly vueModuleContexts: Map<string, string> = new Map();

  collect(
    rows: SnapshotRecordGroups,
    ledger?: AnalysisSnapshot['inputs'],
  ): void {
    for (const [id, { filePath, sourceVersion }] of Object.entries(
      rows.importers,
    )) {
      if (this.#legacy !== undefined) {
        this.#legacy.push([id, { filePath, sourceVersion }]);
        continue;
      }
      let versions = this.#files.get(filePath);
      if (versions === undefined) {
        versions = new Map();
        this.#files.set(filePath, versions);
      }
      let version = versions.get(sourceVersion);
      if (version === undefined) {
        version = Object.freeze({ filePath, sourceVersion });
        versions.set(sourceVersion, version);
      }
      this.#ids.push(id);
      this.#versions.push(version);
    }
    this.collectVue(Object.entries(rows.vueContexts), ledger);
  }

  orderedImporters(table: object): Iterable<ImporterSourceVersion> {
    const index = storedHashIndex(table);
    return index?.size === this.#ids.length &&
      this.#ids.every((id, offset) => index.key(offset) === id)
      ? orderedVersions(index, this.#versions)
      : this.importerVersions;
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
