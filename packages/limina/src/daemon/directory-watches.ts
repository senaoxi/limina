import { normalizeAbsolutePath } from '#utils/path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { type FSWatcher, lstatSync, realpathSync, watch } from 'node:fs';
import path from 'pathe';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';

interface Subscription {
  readonly watcher: FSWatcher;
  readonly identity: string;
}

interface WatchEvents {
  change(directory: string, name: string, event: 'change' | 'rename'): void;
  lost(directory: string): void;
  unknown(): void;
}

function readDirectory(directory: string) {
  const info = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (
    !info?.isDirectory() ||
    !info.ino ||
    normalizeAbsolutePath(realpathSync.native(directory)) !== directory
  )
    return null;
  return {
    identity: [info.dev, info.ino].join(':'),
    stamp: [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(':'),
  };
}

// One non-recursive handle per physical directory. A handle is its own
// generation token. Retire ownership before close, including on rollback.
export class DirectoryWatches {
  #live = new Map<string, Subscription>();
  #parked?: Map<string, Subscription>;
  readonly #events: WatchEvents;
  // Avoid retaining the subscribing client's socket, preflight or caches.
  readonly #inSession = AsyncLocalStorage.snapshot();
  #releaseErrors = 0;

  constructor(events: WatchEvents) {
    this.#events = events;
  }

  #close(item: Subscription): void {
    try {
      item.watcher.close();
    } catch {
      this.#releaseErrors++;
    }
  }

  get size(): number {
    return this.#live.size;
  }
  get releaseErrors(): number {
    return this.#releaseErrors;
  }
  directories(): MapIterator<string> {
    return this.#live.keys();
  }
  has(directory: string): boolean {
    return this.#live.has(directory);
  }

  isCurrent(directory: string): boolean {
    const live = this.#live.get(directory);
    try {
      return (
        live !== undefined &&
        readDirectory(directory)?.identity === live.identity
      );
    } catch {
      return false;
    }
  }

  checkRoot(logical: string, physical: string): void {
    try {
      if (normalizeAbsolutePath(realpathSync.native(logical)) === physical)
        return;
    } catch {
      // No parent event is required for a link that moved during admission.
    }
    if (this.has(physical)) this.#events.lost(physical);
    throw new AnalysisInputDriftError(logical);
  }

  check(directory: string, stamp: string): void {
    const live = this.#live.get(directory);
    const current = readDirectory(directory);
    if (!live || !current || live.identity !== current.identity) {
      if (live) this.#events.lost(directory);
      throw new AnalysisInputDriftError(directory);
    }
    if (current.stamp !== stamp) throw new AnalysisInputDriftError(directory);
  }

  install(directory: string, stamp?: string): void {
    const existing = this.#live.get(directory);
    if (existing) {
      if (stamp && !stamp.startsWith(`${existing.identity}:`)) {
        this.#events.lost(directory);
        throw new AnalysisInputDriftError(directory);
      }
      return;
    }
    const before = readDirectory(directory);
    if (!before || (stamp && before.stamp !== stamp))
      throw new AnalysisInputDriftError(directory);
    // A fresh binding can reclaim an old physical handle only after
    // validation selected the directory and its identity still matches.
    const parked = this.#parked?.get(directory);
    if (parked) {
      this.#parked!.delete(directory);
      if (parked.identity === before.identity) {
        this.#live.set(directory, parked);
        return;
      }
      this.#close(parked);
    }
    const watcher = this.#inSession(() =>
      watch(
        directory,
        { persistent: false, recursive: false },
        (event, name) => {
          if (this.#live.get(directory)?.watcher !== watcher) return;
          // Directory removal can be reported as a change to its own name,
          // including on a handle which still follows the original inode.
          if (
            (!name || name === path.basename(directory)) &&
            !this.isCurrent(directory)
          ) {
            this.#events.lost(directory);
            return;
          }
          if (
            !name ||
            name === '.' ||
            name === '..' ||
            path.basename(name) !== name
          ) {
            this.#events.unknown();
            return;
          }
          this.#events.change(directory, name, event);
        },
      ),
    );
    this.#live.set(directory, { watcher, identity: before.identity });
    try {
      watcher.once('error', () => {
        if (this.#live.get(directory)?.watcher === watcher)
          this.#events.lost(directory);
        else if (this.#parked?.get(directory)?.watcher === watcher) {
          this.#parked.delete(directory);
          this.#close({ watcher, identity: before.identity });
        }
      });
      const after = readDirectory(directory);
      if (!after || after.stamp !== before.stamp)
        throw new AnalysisInputDriftError(directory);
    } catch (error) {
      this.release(directory);
      throw error;
    }
  }

  release(directory: string): void {
    const item = this.#live.get(directory);
    if (!item) return;
    this.#live.delete(directory);
    this.#close(item);
  }

  // Moving the map retires callbacks synchronously. A large workspace
  // need not close and reopen every matching handle on a forced refresh.
  park(): void {
    this.releaseParked();
    this.#parked = this.#live;
    this.#live = new Map();
  }

  releaseParked(): void {
    if (!this.#parked) return;
    const retired = this.#parked;
    this.#parked = undefined;
    for (const entry of retired.values()) this.#close(entry);
  }

  retain(required: ReadonlySet<string>): void {
    this.releaseParked();
    for (const directory of this.#live.keys()) {
      if (!required.has(directory)) this.release(directory);
    }
  }

  close(): void {
    this.releaseParked();
    for (const directory of this.#live.keys()) this.release(directory);
  }
}
