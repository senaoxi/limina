import { ResidentAnalysis } from '#utils/resident-analysis';
import { AsyncLocalStorage } from 'node:async_hooks';
import { type FSWatcher, lstatSync, watch } from 'node:fs';
import path from 'pathe';
import { ChangeJournal, type WorkspaceChangeKind } from './change-journal';

type Invalidate = (file: string | undefined) => void;

const extensions = new Set([
  '.astro',
  '.cjs',
  '.cts',
  '.js',
  '.json',
  '.jsonc',
  '.jsx',
  '.mjs',
  '.mts',
  '.svelte',
  '.ts',
  '.tsx',
  '.vue',
  '.yaml',
  '.yml',
]);

function renameKind(file: string): WorkspaceChangeKind {
  try {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return 'deleted';
    return entry.isFile() ? 'created' : 'unknown';
  } catch {
    return 'unknown';
  }
}

// Directory notifications are eviction hints. Missed events cannot bypass
// content, membership, negative lookup or physical publication checks.
export class WorkspaceSession {
  readonly #directories = new Map<string, FSWatcher>();
  readonly #onInvalidate?: Invalidate;
  readonly #observed = new Set<string>();
  readonly #requiredDirectories = new Set<string>();
  #closed = false;
  #degraded = false;
  #limited = false;
  // An FSWatcher outlives its subscribing request. Create it in the session's
  // async context so it cannot pin a client's config, socket or analysis scopes.
  readonly #inSession = AsyncLocalStorage.snapshot();
  readonly cache: ResidentAnalysis;
  readonly changes: ChangeJournal = new ChangeJournal();

  constructor(onInvalidate?: Invalidate) {
    this.#onInvalidate = onInvalidate;
    this.cache = new ResidentAnalysis((file) => this.#observe(file));
  }

  #observe(file: string, isRequired = false): void {
    if (this.#closed) return;
    const directory = path.dirname(file);
    if (isRequired) this.#requiredDirectories.add(directory);
    if (this.#directories.has(directory)) return;
    // Optional resolution hints must never consume the budget for owned
    // sources, project configuration and workspace descriptors.
    if (!isRequired && this.#directories.size >= 512) {
      this.#limited = true;
      return;
    }
    try {
      const watcher = this.#inSession(() =>
        watch(directory, { persistent: false }, (event, leaf) => {
          if (leaf) {
            const changed = path.join(directory, leaf);
            this.recordChange(
              changed,
              event === 'rename' ? renameKind(changed) : 'updated',
            );
          } else {
            this.recordChange(undefined, 'unknown');
          }
        }),
      );
      watcher.once('error', () => {
        watcher.close();
        this.#directories.delete(directory);
        this.#degraded = true;
        this.recordChange(undefined, 'unknown');
      });
      this.#directories.set(directory, watcher);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A missing lookup candidate has no directory to watch yet. Track its
      // nearest existing ancestor and still qualify the lookup on every use.
      if (directory !== file && (code === 'ENOENT' || code === 'ENOTDIR')) {
        this.#observe(directory, isRequired);
        return;
      }
      if (!this.#degraded) {
        // Observation can be installed while a new cache row is being linked.
        // Mark the gap without re-entering the cache during insertion.
        this.#degraded = true;
        this.changes.record(undefined, 'unknown');
        this.#onInvalidate?.(undefined);
      }
    }
  }

  #isRelevant(file: string, kind: WorkspaceChangeKind): boolean {
    if (this.#observed.has(file)) return true;
    const segments = new Set(file.split('/'));
    if (segments.has('.git') || segments.has('.limina')) return false;
    // A rename can refer to a directory. Do not mistake a profile directory
    // under an optional ancestor for a JSON file or Knip's scratch directory
    // for a new source root. Explicitly observed inputs won above.
    return kind === 'unknown'
      ? this.#requiredDirectories.has(path.dirname(file)) &&
          path.basename(file) !== '.tsbuild'
      : (kind === 'deleted' && this.#requiredDirectories.has(file)) ||
          extensions.has(path.extname(file).toLowerCase());
  }

  recordChange(
    file: string | undefined,
    kind: WorkspaceChangeKind = 'updated',
  ): void {
    if (this.#closed) return;
    if (file === undefined) {
      this.cache.clear();
      this.changes.record(undefined, 'unknown');
    } else {
      const isRelevant = this.#isRelevant(file, kind);
      this.cache.invalidate(file, isRelevant);
      if (!isRelevant) return;
      this.changes.record(file, kind, this.#observed.has(file));
    }
    this.#onInvalidate?.(file);
  }

  observePaths(files: Iterable<string>): void {
    if (this.#closed) return;
    for (const file of files) {
      this.#observed.add(file);
      this.#observe(file, true);
    }
  }
  close(): void {
    this.#closed = true;
    for (const watcher of this.#directories.values()) watcher.close();
    this.#directories.clear();
    this.#observed.clear();
    this.#requiredDirectories.clear();
    this.cache.clear();
  }
  status(): Record<string, unknown> {
    return {
      cache: this.cache.status(),
      journal: this.changes.status(),
      watch: {
        directories: this.#directories.size,
        degraded: this.#degraded,
        limited: this.#limited,
        observedFiles: this.#observed.size,
      },
    };
  }
}
