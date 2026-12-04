import {
  compressedEvidencePage,
  type CompressedEvidencePage,
  decodeEvidencePage,
} from '../analysis-cache/compressed-evidence-page';
import { ArchivedNativeSnapshot } from '../build-graph/native-analysis-payload';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import type { FileDependencyFacts } from '../typescript-semantic/file-dependency-facts';
import { createImportRecordIdentity } from '../typescript-semantic/import-record';
import {
  type NativeContextData,
  NativeDependencyContext,
} from '../typescript-semantic/native-dependency-context';

type RuntimeContextData = Pick<
  NativeContextData,
  'inventory' | 'records' | 'syntax'
>;

export class PrivateNativeContext {
  static capture(
    context: NativeDependencyContext,
    aliases: readonly unknown[],
  ): PrivateNativeContext | undefined {
    const facts: NativeDependencyFact[] = [];
    const records: RuntimeContextData['records'][number][] = [];
    const syntax = new Map<string, FileDependencyFacts>();
    for (const file of context.getContributionFileNames()) {
      const parsed = context.getFileDependencyFacts(file);
      if (parsed !== undefined) syntax.set(file, parsed);
      for (const [record, fact] of context.getCapturedDependencyFacts(file)) {
        records.push({ record });
        facts.push(fact);
      }
    }
    const archive = ArchivedNativeSnapshot.capture(
      context.nativeEvidence,
      aliases,
      facts,
    );
    if (archive === undefined) return undefined;
    const data: RuntimeContextData = {
      inventory: context.nativeInventory,
      records,
      syntax,
    };
    return new PrivateNativeContext(archive, compressedEvidencePage(data));
  }

  readonly #page: CompressedEvidencePage;
  readonly archive: ArchivedNativeSnapshot;

  private constructor(
    archive: ArchivedNativeSnapshot,
    page: CompressedEvidencePage,
  ) {
    this.archive = archive;
    this.#page = page;
  }

  borrow(): NativeDependencyContext {
    const data = decodeEvidencePage<RuntimeContextData>(this.#page);
    const { snapshot, facts } = this.archive.projectFacts(true);
    if (data.records.length !== facts.length)
      throw new Error('Incomplete native runtime occurrence inventory.');
    return new NativeDependencyContext({
      context: snapshot.contexts[0]!,
      captured: {
        ...data,
        evidence: snapshot,
        facts: new Map(
          data.records.map(({ record }, index) => [
            createImportRecordIdentity(record),
            facts[index]!,
          ]),
        ),
      },
    });
  }
}
