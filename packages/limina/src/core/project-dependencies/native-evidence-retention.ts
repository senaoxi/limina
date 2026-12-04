import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import {
  archiveNativeAnalysisEntry,
  issuedArchiveEntry,
  retainArchivedNativeAnalysis,
  retainNativeAnalysis,
} from '../build-graph/native-analysis-evidence';
import {
  ArchivedNativeSnapshot,
  nativeQueries,
} from '../build-graph/native-analysis-payload';
import type { DependencyAnalysisResult } from '../build-graph/types';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import type { ProjectDependencyCaches } from './contracts';

export function retainNativeObservation(
  caches: ProjectDependencyCaches | undefined,
  snapshot: NativeEvidenceSnapshot | undefined,
): void {
  if (caches === undefined || snapshot === undefined) return;
  caches.nativeObservations ??= new NativeObservations();
  caches.nativeObservations.retain(snapshot);
}

function observationId(snapshot: NativeEvidenceSnapshot): string {
  return nativeFingerprint([
    snapshot.contexts.map((context) => context.id),
    snapshot.failures.map((failure) => failure.id),
  ]);
}

export class NativeObservations {
  readonly #entries = new Map<
    string,
    NativeEvidenceSnapshot | ArchivedNativeSnapshot
  >();
  readonly #published = new WeakSet<NativeEvidenceSnapshot>();

  retain(snapshot: NativeEvidenceSnapshot): void {
    this.#entries.set(observationId(snapshot), snapshot);
  }

  markPublished(snapshot: NativeEvidenceSnapshot): void {
    this.#published.add(snapshot);
    const id = observationId(snapshot);
    const existing = this.#entries.get(id);
    if (
      existing instanceof ArchivedNativeSnapshot &&
      existing.matches(snapshot)
    )
      this.#entries.set(id, snapshot);
  }

  archive(
    snapshot: NativeEvidenceSnapshot,
    capture: () => ArchivedNativeSnapshot | undefined,
  ): ArchivedNativeSnapshot | undefined {
    const id = observationId(snapshot);
    if (this.#published.has(snapshot) || this.#entries.get(id) !== snapshot)
      return undefined;
    const archived = capture();
    if (archived !== undefined) {
      archiveNativeAnalysisEntry(snapshot, archived);
      this.#entries.set(id, archived);
    }
    return archived;
  }

  contexts(): IteratorObject<
    NativeEvidenceSnapshot['contexts'][number],
    undefined
  > {
    return this.#entries.values().flatMap((value) => value.contexts);
  }

  retainIn(analysis: DependencyAnalysisResult): void {
    for (const value of this.#entries.values()) {
      if (value instanceof ArchivedNativeSnapshot)
        retainArchivedNativeAnalysis(analysis, value);
      else retainNativeAnalysis(analysis, value);
    }
  }

  *failureDetails(): Generator<string, void> {
    for (const value of this.#entries.values()) {
      if (value instanceof ArchivedNativeSnapshot)
        yield* nativeQueries.failureDetails(issuedArchiveEntry(value));
      else for (const failure of value.failures) yield failure.detail;
    }
  }
}
