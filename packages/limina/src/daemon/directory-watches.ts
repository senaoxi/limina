import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  normalizedParentDirectory,
} from '#utils/path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'pathe';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import {
  RegionWatches,
  type WatchBindings,
  type WatchRequest,
  type WatchTree,
} from './region-watches';

export type WatchEvent = 'create' | 'update' | 'delete';

interface WatchEvents {
  tracksSource?(file: string): boolean;
  change(directory: string, name: string, event: WatchEvent): void;
  lost(directory: string): void;
  unknown(): void;
}

export function hasRootBinding(logical: string, physical: string): boolean {
  try {
    return normalizeAbsolutePath(realpathSync.native(logical)) === physical;
  } catch {
    return false;
  }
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

// Remember directory identities independently of the physical subscriptions.
// One Parcel stream can report changes for many admitted directories.
export class DirectoryWatches {
  readonly #live = new Map<string, string>();
  readonly #events: WatchEvents;
  readonly #regions: RegionWatches;
  // Avoid retaining the subscribing client's socket, preflight or caches.
  readonly #inSession = AsyncLocalStorage.snapshot();

  constructor(events: WatchEvents) {
    this.#events = events;
    this.#regions = new RegionWatches(
      (root, file, type) => {
        if (!isPathInsideDirectory(file, root)) return;
        if (file === root) {
          if (!this.has(root)) {
            if (type === 'delete') this.#regions.releaseSubtree(root);
            return;
          }
          if (type === 'delete' || !this.isCurrent(root)) events.lost(root);
          return;
        }
        const directory = normalizedParentDirectory(file);
        // A failed batch never admits a new directory. Its exact recovery
        // name can still arrive on the enclosing Region's existing stream.
        if (
          !this.has(directory) &&
          !this.has(file) &&
          !events.tracksSource?.(file)
        )
          return;
        events.change(directory, path.basename(file), type);
      },
      (root) => {
        if (!this.has(root)) {
          this.#regions.releaseSubtree(root);
          return;
        }
        events.lost(root);
      },
    );
  }

  async open(
    request: WatchRequest,
    isActive: () => boolean,
  ): Promise<WatchTree> {
    const { root } = request;
    const identity = this.#live.get(root);
    if (!identity || !isActive()) throw new AnalysisInputDriftError(root);
    const existing = this.#regions.find(request, identity);
    if (existing) return existing;
    const before = readDirectory(root);
    if (before?.identity !== identity) throw new AnalysisInputDriftError(root);
    const tree = await this.#inSession(() =>
      this.#regions.install(request, identity, isActive),
    );
    this.check(root, before.stamp);
    return tree;
  }

  get regionCount(): number {
    return this.#regions.count('region');
  }
  get anchorCount(): number {
    return this.#regions.count('anchor');
  }

  get size(): number {
    return this.#live.size;
  }
  get releaseErrors(): number {
    return this.#regions.releaseErrors;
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
      return live !== undefined && readDirectory(directory)?.identity === live;
    } catch {
      return false;
    }
  }

  checkRoot(logical: string, physical: string): void {
    if (hasRootBinding(logical, physical)) return;
    if (this.has(physical)) this.#events.lost(physical);
    throw new AnalysisInputDriftError(logical);
  }

  check(directory: string, stamp: string): void {
    const live = this.#live.get(directory);
    const current = readDirectory(directory);
    if (!live || !current || live !== current.identity) {
      if (live) this.#events.lost(directory);
      throw new AnalysisInputDriftError(directory);
    }
    if (current.stamp !== stamp) throw new AnalysisInputDriftError(directory);
  }

  install(directory: string, stamp?: string): void {
    const existing = this.#live.get(directory);
    if (existing) {
      if (stamp && !stamp.startsWith(`${existing}:`)) {
        this.#events.lost(directory);
        throw new AnalysisInputDriftError(directory);
      }
      return;
    }
    const identity =
      stamp?.split(':', 2).join(':') ?? readDirectory(directory)?.identity;
    if (!identity) throw new AnalysisInputDriftError(directory);
    this.#live.set(directory, identity);
  }

  release(directory: string): void {
    this.#live.delete(directory);
  }

  releaseSubtree(directory: string): void {
    if (this.#regions.releaseSubtree(directory)) this.#events.unknown();
  }

  canReuse(regions: ReadonlyMap<string, WatchTree>): boolean {
    return this.#regions.canReuse(regions);
  }

  retainTrees(trees: WatchBindings): void {
    // If an inotify replacement has retired the old tree, discarding the
    // candidate cannot restore coverage. Keep fast reuse blocked.
    if (!this.#regions.retain(trees)) this.#events.unknown();
  }

  retain(required: ReadonlySet<string>, trees: WatchBindings): void {
    this.retainTrees(trees);
    for (const directory of this.#live.keys()) {
      if (!required.has(directory)) this.release(directory);
    }
  }

  detachForRebind(): void {
    this.#regions.detachForRebind();
    this.#live.clear();
  }

  close(): void {
    this.#regions.retain();
    this.#live.clear();
  }
}
