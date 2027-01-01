import type { IncrementalTrace } from '../application/analysis/incremental-trace';

export type WorkspaceChangeKind =
  | 'created'
  | 'updated'
  | 'deleted'
  | 'unknown'
  | 'directory';

interface WorkspaceChange {
  readonly version: number;
  readonly kind: WorkspaceChangeKind;
  readonly directoryVersion?: number;
}

// Keep one high-water mark per path. Different plans can consume the same
// history independently, so one completed request never clears another's edits.
export class ChangeJournal {
  readonly #last = new Map<string, WorkspaceChange>();
  readonly #counts = {
    created: 0,
    deleted: 0,
    updated: 0,
    unknown: 0,
    directory: 0,
  };
  #version = 0;
  #lostThrough = 0;
  #unlocatedThrough = 0;
  #evictions = 0;

  // Watch callbacks may arrive between command leases, outside their async contexts.
  trace?: IncrementalTrace;

  get version(): number {
    return this.#version;
  }

  record(
    file: string | undefined,
    event: WorkspaceChangeKind,
    isObserved = false,
    viaExtends?: string,
  ): void {
    // Atomic replacement can report a rename for an existing source.
    const kind =
      file !== undefined &&
      event === 'created' &&
      isObserved &&
      this.#last.get(file)?.kind !== 'deleted'
        ? 'updated'
        : event;
    const version = ++this.#version;
    this.#counts[kind]++;
    this.trace?.emit({
      kind: 'journal',
      version,
      file: file === undefined ? undefined : this.trace.path(file),
      event,
      effective: kind,
      observed: isObserved,
      viaExtends: viaExtends && this.trace.path(viaExtends),
    });
    if (kind === 'unknown' || kind === 'directory') this.#lostThrough = version;
    if (kind === 'unknown' || file === undefined)
      this.#unlocatedThrough = version;
    if (file === undefined) {
      this.#last.clear();
      return;
    }
    const directoryVersion =
      kind === 'directory' ? version : this.#last.get(file)?.directoryVersion;
    this.#last.delete(file);
    this.#last.set(file, { kind, version, directoryVersion });
    if (this.#last.size <= 4096) return;
    const [oldest, change] = this.#last.entries().next().value!;
    this.#lostThrough = Math.max(change.version, this.#lostThrough);
    this.#unlocatedThrough = Math.max(this.#unlocatedThrough, change.version);
    this.#last.delete(oldest);
    this.#evictions++;
  }

  since(version: number): {
    version: number;
    overflow: boolean;
    files: readonly string[];
  } {
    const files: string[] = [];
    const hasOverflow = version < this.#lostThrough || version > this.#version;
    if (version !== this.#version) {
      for (const [file, change] of this.#last) {
        if (change.version <= version) continue;
        files.push(file);
      }
    }
    return { version: this.#version, overflow: hasOverflow, files };
  }

  // Exact-file readers cannot infer edits inside a renamed directory. A
  // batch can rediscover the root sets and qualify every lookup below it.
  batchSince(
    version: number,
  ): ReturnType<ChangeJournal['since']> & { directories: string[] } {
    const changes = this.since(version);
    const directories = changes.files.filter(
      (file) => (this.#last.get(file)?.directoryVersion ?? 0) > version,
    );
    return {
      ...changes,
      directories,
      overflow: version < this.#unlocatedThrough || version > this.#version,
    };
  }

  status(): Record<string, number> {
    return {
      ...this.#counts,
      evictions: this.#evictions,
      lostThrough: this.#lostThrough,
      paths: this.#last.size,
      version: this.#version,
    };
  }
}
