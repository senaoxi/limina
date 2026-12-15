export type WorkspaceChangeKind = 'created' | 'updated' | 'deleted' | 'unknown';

interface WorkspaceChange {
  readonly version: number;
  readonly kind: WorkspaceChangeKind;
}

// Keep one high-water mark per path. Different plans can consume the same
// history independently, so one completed request never clears another's edits.
export class ChangeJournal {
  readonly #last = new Map<string, WorkspaceChange>();
  readonly #counts = { created: 0, deleted: 0, updated: 0, unknown: 0 };
  #version = 0;
  #lostThrough = 0;
  #evictions = 0;

  get version(): number {
    return this.#version;
  }

  record(
    file: string | undefined,
    event: WorkspaceChangeKind,
    isObserved = false,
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
    if (kind === 'unknown') this.#lostThrough = version;
    if (file === undefined) {
      this.#last.clear();
      return;
    }
    this.#last.delete(file);
    this.#last.set(file, { kind, version });
    if (this.#last.size <= 4096) return;
    const [oldest, change] = this.#last.entries().next().value!;
    this.#lostThrough = Math.max(change.version, this.#lostThrough);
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
