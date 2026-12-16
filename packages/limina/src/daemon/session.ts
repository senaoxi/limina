import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type FSWatcher,
  lstatSync,
  opendirSync,
  realpathSync,
  watch,
} from 'node:fs';
import path from 'pathe';
import { ChangeJournal, type WorkspaceChangeKind } from './change-journal';

type Invalidate = (file: string | undefined) => void;

interface DirectoryWatch {
  readonly watcher: FSWatcher;
  isRequired: boolean;
  origin?: string;
}

const optionalLimit = 512;
const ignoredDirectories = new Set([
  '.git',
  '.limina',
  '.tsbuild',
  'node_modules',
]);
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

// Directory notifications are eviction hints. Missed events cannot bypass
// content, membership, negative lookup or physical publication checks.
export class WorkspaceSession {
  readonly #directories = new Map<string, DirectoryWatch>();
  readonly #onInvalidate?: Invalidate;
  readonly #observed = new Set<string>();
  readonly #sources = new Set<string>();
  #sourceDirectories = new Set<string>();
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
    this.cache = new ResidentAnalysis((file) =>
      this.#watch(path.dirname(file)),
    );
  }

  #watch(directory: string, isRequired = false, origin?: string): void {
    if (this.#closed) return;
    const current = this.#directories.get(directory);
    if (current) {
      current.isRequired ||= isRequired;
      if (origin) current.origin = origin;
      return;
    }
    // Optional resolution and discovery hints share the same directory budget.
    if (!isRequired && this.#directories.size >= optionalLimit) {
      this.#limited = true;
      return;
    }
    try {
      const watcher = this.#inSession(() =>
        watch(directory, { persistent: false }, (event, leaf) => {
          if (this.#directories.get(directory)?.watcher !== watcher) return;
          if (
            !leaf ||
            leaf === '.' ||
            leaf === '..' ||
            path.basename(leaf) !== leaf
          ) {
            this.recordChange(undefined, 'unknown');
            return;
          }
          const file = path.join(directory, leaf);
          if (event === 'rename') this.#rename(directory, file);
          else this.recordChange(file);
        }),
      );
      watcher.once('error', () => {
        if (this.#directories.get(directory)?.watcher !== watcher) return;
        this.#unwatch(directory);
        this.#degraded = true;
        this.recordChange(undefined, 'unknown');
      });
      this.#directories.set(directory, { watcher, isRequired, origin });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A missing lookup candidate has no directory to watch yet. Track its
      // nearest existing ancestor and still qualify the lookup on every use.
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = path.dirname(directory);
        if (parent !== directory) this.#watch(parent, isRequired);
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

  #unwatch(directory: string): void {
    this.#directories.get(directory)?.watcher.close();
    this.#directories.delete(directory);
  }

  #rename(parent: string, file: string): void {
    let entry;
    try {
      entry = lstatSync(file, { throwIfNoEntry: false });
    } catch {
      this.recordChange(undefined, 'unknown');
      return;
    }
    // A replacement may reuse the name while the old handle follows the
    // original inode. Even an unwatched ancestor can have watched children.
    const prefix = `${file}/`;
    const restore: string[] = [];
    let hasRetired = false;
    for (const [directory, item] of this.#directories) {
      if (directory !== file && !directory.startsWith(prefix)) continue;
      if (item.isRequired) restore.push(directory);
      hasRetired = true;
      this.#unwatch(directory);
    }
    if (!hasRetired && (!entry || entry.isFile())) {
      this.recordChange(file, entry ? 'created' : 'deleted');
      return;
    }
    this.recordChange(file, 'unknown');
    if (!entry?.isDirectory()) return;
    for (const directory of restore) this.#watch(directory, true);
    const origin = this.#sourceDirectories.has(parent)
      ? parent
      : this.#directories.get(parent)?.origin;
    if (origin && !ignoredDirectories.has(path.basename(file))) {
      this.#discover(file, origin);
    }
  }

  #discover(directory: string, origin: string): void {
    // A directory rename already marked the journal incomplete. Bound both
    // new handles and synchronous work, even for a single huge directory.
    const pending = [directory];
    let remaining = optionalLimit;
    while (pending.length > 0) {
      const current = pending.pop()!;
      try {
        const before = lstatSync(current);
        if (
          !before.isDirectory() ||
          normalizeAbsolutePath(realpathSync.native(current)) !== current
        )
          continue;
        this.#watch(current, false, origin);
        if (!this.#directories.has(current)) return;
        const after = lstatSync(current, { throwIfNoEntry: false });
        if (
          !after?.isDirectory() ||
          after.dev !== before.dev ||
          after.ino !== before.ino
        ) {
          this.#unwatch(current);
          continue;
        }
        const entries = opendirSync(current);
        try {
          for (
            let entry = entries.readSync();
            entry;
            entry = entries.readSync()
          ) {
            if (remaining === 0) {
              this.#limited = true;
              return;
            }
            remaining--;
            if (path.basename(entry.name) !== entry.name) continue;
            const child = path.join(current, entry.name);
            if (entry.isDirectory() && !ignoredDirectories.has(entry.name))
              pending.push(child);
            else if (entry.isFile()) this.recordChange(child, 'created');
          }
        } finally {
          entries.closeSync();
        }
      } catch {
        this.#unwatch(current);
        this.#degraded = true;
        this.recordChange(undefined, 'unknown');
        return;
      }
    }
  }

  #isRelevant(file: string, kind: WorkspaceChangeKind): boolean {
    if (this.#observed.has(file) || this.#sources.has(file)) return true;
    const segments = new Set(file.split('/'));
    if (segments.has('.git') || segments.has('.limina')) return false;
    // A rename can refer to a directory. Do not mistake a profile directory
    // under an optional ancestor for a JSON file or Knip's scratch directory
    // for a new source root. Explicitly observed inputs won above.
    if (kind === 'unknown') {
      const parent = this.#directories.get(path.dirname(file));
      return (
        (parent?.isRequired || parent?.origin !== undefined) &&
        path.basename(file) !== '.tsbuild'
      );
    }
    return (
      (kind === 'deleted' &&
        this.#directories.get(file)?.isRequired === true) ||
      extensions.has(path.extname(file).toLowerCase())
    );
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
      this.changes.record(
        file,
        kind,
        this.#observed.has(file) || this.#sources.has(file),
      );
    }
    this.#onInvalidate?.(file);
  }

  observePaths(files: Iterable<string>): void {
    if (this.#closed) return;
    for (const file of files) {
      this.#sources.delete(file);
      this.#observed.add(file);
      this.#watch(path.dirname(file), true);
    }
  }

  observeSources(root: string, files: Iterable<string>): void {
    if (this.#closed) return;
    // Only the current graph's workspace parents can authorize discovery.
    // Config dependencies outside this scope keep their own explicit watches.
    this.#sources.clear();
    const directories = new Set<string>();
    for (const file of files) {
      if (!this.#observed.has(file)) this.#sources.add(file);
      const directory = path.dirname(file);
      this.#watch(directory, true);
      if (
        !directories.has(directory) &&
        isPathInsideDirectory(directory, root) &&
        directory
          .split('/')
          .every((segment) => !ignoredDirectories.has(segment))
      ) {
        directories.add(directory);
      }
    }
    const vacated = this.#sourceDirectories.difference(directories);
    this.#sourceDirectories = directories;
    for (const [directory, item] of this.#directories) {
      // A move can lose the old name's event. Only a shrinking graph needs
      // to revisit vacated parents and optional descendants on disk.
      if (
        vacated.size > 0 &&
        (vacated.has(directory) || (item.origin && !directories.has(directory)))
      ) {
        let isPresent = false;
        try {
          isPresent =
            lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ===
            true;
        } catch {
          this.#degraded = true;
        }
        if (!isPresent) {
          this.#unwatch(directory);
          this.changes.record(directory, 'unknown');
          this.#onInvalidate?.(directory);
          continue;
        }
      }
      if (!item.origin || directories.has(item.origin)) continue;
      if (item.isRequired) item.origin = undefined;
      else this.#unwatch(directory);
    }
  }

  close(): void {
    this.#closed = true;
    for (const { watcher } of this.#directories.values()) watcher.close();
    this.#directories.clear();
    this.#observed.clear();
    this.#sources.clear();
    this.#sourceDirectories.clear();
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
        observedFiles: this.#observed.size + this.#sources.size,
      },
    };
  }
}
