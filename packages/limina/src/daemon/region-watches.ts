import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import type { AsyncSubscription, Event } from '@parcel/watcher';
import { setTimeout as delay } from 'node:timers/promises';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import {
  backend,
  loadWatcherBackend,
  type WatcherBackend,
} from './watcher-backend';

type Deliver = (root: string, file: string, type: Event['type']) => void;

export interface WatchRequest {
  readonly root: string;
  readonly kind: 'anchor' | 'region';
  readonly names: ReadonlySet<string>;
  readonly links?: readonly string[];
  readonly shouldReopen?: boolean;
}

export interface WatchTree extends WatchRequest {
  readonly identity: string;
  subscription?: AsyncSubscription;
}

export interface WatchBindings {
  regions: Map<string, WatchTree>;
  readonly anchors: Map<string, WatchTree>;
}

// Drafts can open a different mask for a root while the previous generation
// is still in use. Compare the actual binding on commit and rollback.
export class RegionWatches {
  readonly #live = new Map<string, Set<WatchTree>>();
  readonly #anchors = new Set<WatchTree>();
  #committed?: ReadonlyMap<string, WatchTree>;
  readonly #closing = new Set<Promise<void>>();
  readonly #deliver: Deliver;
  readonly #lost: (root: string) => void;
  #watcher?: Promise<WatcherBackend>;
  #releaseErrors = 0;

  constructor(deliver: Deliver, lost: (root: string) => void) {
    this.#deliver = deliver;
    this.#lost = lost;
  }

  async #unsubscribe(
    subscription: AsyncSubscription,
    isDetached: boolean,
  ): Promise<void> {
    try {
      // On a deleted root, 2.6.0 stops the FSEvents stream on its own
      // run loop. Immediate unsubscription can race that stop and crash
      // the process. Retire delivery synchronously, then give the native
      // callback a recovery interval before releasing or reusing the root.
      if (isDetached && backend === 'fs-events') await delay(50);
      await subscription.unsubscribe();
    } catch {
      this.#releaseErrors++;
    }
  }

  async #close(
    subscription: AsyncSubscription,
    isDetached: boolean,
  ): Promise<void> {
    const closing = this.#unsubscribe(subscription, isDetached);
    this.#closing.add(closing);
    await closing;
    this.#closing.delete(closing);
  }

  #release(tree: WatchTree, isDetached = false): void {
    const peers = this.#live.get(tree.root);
    if (!peers?.delete(tree)) return;
    if (tree.kind === 'region') this.#committed = undefined;
    else this.#anchors.delete(tree);
    if (peers.size === 0) this.#live.delete(tree.root);
    if (tree.subscription) this.#close(tree.subscription, isDetached);
  }

  #covers(required: ReadonlyMap<string, WatchTree>): boolean {
    return required
      .values()
      .every((tree) => this.#live.get(tree.root)?.has(tree));
  }

  count(kind: WatchRequest['kind']): number {
    let count = 0;
    for (const peers of this.#live.values())
      for (const tree of peers)
        if (tree.kind === kind && tree.subscription) count++;
    return count;
  }

  get releaseErrors(): number {
    return this.#releaseErrors;
  }

  canReuse(regions: ReadonlyMap<string, WatchTree>): boolean {
    return this.#committed === regions;
  }

  // On Windows, @parcel/watcher 2.6.0's WindowsBackend::unsubscribe destroys
  // Subscription while a ReadDirectoryChangesW completion APC can still be
  // pending (parcel-bundler/watcher#262). Detach committed reuse on non-forced
  // config resets so unchanged roots can be re-adopted via find() without
  // unsubscribing, while retain() still releases changed or discarded trees.
  detachForRebind(): void {
    this.#committed = undefined;
  }

  retain(required?: WatchBindings): boolean {
    // Region topology and exact inputs have independent lifetimes. For an
    // unchanged plan, only reconcile the small set of external masks.
    const stable = required && this.canReuse(required.regions);
    if (!stable) {
      for (const [root, peers] of this.#live)
        for (const tree of peers)
          if (tree.kind === 'region' && required?.regions.get(root) !== tree)
            this.#release(tree);
    }
    for (const tree of this.#anchors)
      if (required?.anchors.get(tree.root) !== tree) this.#release(tree);
    if (!required) return true;
    if (!stable) {
      if (!this.#covers(required.regions)) return false;
      this.#committed = required.regions;
    }
    return this.#covers(required.anchors);
  }

  releaseSubtree(directory: string): boolean {
    // A moved inode can remain watched inside node_modules until the
    // shared inotify fd closes. Requalify all users of that fd on loss.
    if (
      backend === 'inotify' &&
      this.#live
        .keys()
        .some(
          (root) =>
            isPathInsideDirectory(directory, root) ||
            isPathInsideDirectory(root, directory),
        )
    ) {
      this.retain();
      return true;
    }
    for (const [root, peers] of this.#live)
      if (isPathInsideDirectory(root, directory))
        for (const tree of peers) this.#release(tree, true);
    return false;
  }

  find(request: WatchRequest, identity: string): WatchTree | undefined {
    if (request.shouldReopen) return undefined;
    const peers = this.#live.get(request.root);
    return peers
      ?.values()
      .find(
        (tree) =>
          tree.subscription !== undefined &&
          tree.identity === identity &&
          tree.kind === request.kind &&
          tree.links?.length === request.links?.length &&
          (!tree.links ||
            tree.links.every(
              (name, index) => name === request.links?.[index],
            )) &&
          request.names.size === tree.names.size &&
          request.names.values().every((name) => tree.names.has(name)),
      );
  }

  async install(
    request: WatchRequest,
    identity: string,
    isActive: () => boolean,
  ): Promise<WatchTree> {
    const { root, kind, names } = request;
    if (!isActive()) throw new AnalysisInputDriftError(root);
    // Linux caches its listing by root alone. A region needs a fresh listing
    // when its outputs or identity change. Same-directory exact masks only need
    // the parent inode, so the committed mask can survive a draft rollback.
    const previous = this.#live.get(root);
    if (backend === 'inotify' && previous) {
      for (const tree of previous)
        if (
          kind === 'region' ||
          tree.kind === 'region' ||
          tree.identity !== identity
        )
          this.#release(tree);
    }
    if (this.#closing.size > 0) await Promise.all(this.#closing);
    // Concurrent roots share a single lazy import for the session.
    this.#watcher ??= loadWatcherBackend();
    const watcher = await this.#watcher;
    if (!isActive()) throw new AnalysisInputDriftError(root);
    const tree: WatchTree = { ...request, identity, names: new Set(names) };
    const peers = this.#live.get(root) ?? new Set<WatchTree>();
    if (kind === 'region') this.#committed = undefined;
    else this.#anchors.add(tree);
    peers.add(tree);
    this.#live.set(root, peers);
    try {
      const subscription = await watcher.subscribe(
        root,
        tree.names,
        kind === 'anchor',
        (error, events) => {
          if (!peers.has(tree)) return;
          if (error) {
            this.#lost(root);
            return;
          }
          for (const event of events) {
            if (!peers.has(tree)) break;
            this.#deliver(root, normalizeAbsolutePath(event.path), event.type);
          }
        },
        tree.links,
      );
      if (!peers.has(tree) || !isActive()) {
        await this.#close(subscription, true);
        throw new AnalysisInputDriftError(root);
      }
      tree.subscription = subscription;
      return tree;
    } catch (error) {
      this.#release(tree);
      throw error;
    }
  }
}
