import { normalizeAbsolutePath, normalizedParentDirectory } from '#utils/path';
import { optionalLstat, pathLinkBindings } from '#utils/path-binding';
import { canonicalProjectedPathSync } from '#utils/physical-file-identity';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'pathe';
import {
  isIgnoredWatchPath,
  type WorkspaceWatchScope,
} from '../core/workspace/validated-context';
import type { DirectoryWatches } from './directory-watches';

export interface SourceIdentity {
  readonly binding: string;
  readonly hash: string;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// A draft and its predecessor can share handles without sharing input roles.
// Nothing in the resident history alone can authorize a new subscription.
export class WatchInputs {
  readonly #anchors = new Map<string, Set<string>>();
  readonly #lookupAnchors = new Map<string, Set<string>>();
  readonly #opening = new Map<string, string>();
  #memberKeys?: Set<string>;
  readonly #watches: DirectoryWatches;
  readonly #lookupPaths = new Set<string>();
  #lookupKey?: (file: string) => string;
  readonly required: Set<string> = new Set<string>();
  readonly observed: Set<string> = new Set<string>();
  readonly sources: Set<string> = new Set<string>();
  identities: Map<string, SourceIdentity> = new Map<string, SourceIdentity>();
  readonly extendedDependents: Map<string, Set<string>> = new Map<
    string,
    Set<string>
  >();
  readonly linkedRoots: Map<string, string> = new Map<string, string>();
  scope?: WorkspaceWatchScope;
  readonly shouldRefresh: boolean;

  constructor(watches: DirectoryWatches, shouldRefresh = false) {
    this.#watches = watches;
    this.shouldRefresh = shouldRefresh;
  }

  #subscribe(directory: string, stamp?: string): void {
    this.#watches.install(directory, stamp);
    this.required.add(directory);
  }

  // Watch the first reachable name, without promoting its siblings. A link
  // in that path also needs subscriptions for its intermediate spellings.
  #anchorName(
    file: string,
    target: string,
    key?: (file: string) => string,
  ): boolean {
    let child = file;
    for (;;) {
      const parent = normalizedParentDirectory(child);
      if (parent === child || isIgnoredWatchPath(parent)) return false;
      let directory: string;
      try {
        directory = normalizeAbsolutePath(realpathSync.native(parent));
        if (!lstatSync(directory).isDirectory()) {
          child = parent;
          continue;
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
        child = parent;
        continue;
      }
      if (this.ignores(directory, parent)) return false;
      const name = path.join(directory, path.basename(child));
      if (this.ignores(name, child)) return false;
      this.#subscribe(directory);
      // Keep the real directory spelling for fs.watch. A compiler probe
      // can use a different case policy, even for its first missing name.
      const anchors = key ? this.#lookupAnchors : this.#anchors;
      const id = key ? key(name) : name;
      const targets = anchors.get(id) ?? new Set<string>();
      targets.add(target);
      anchors.set(id, targets);
      const isAliasedParent =
        directory !== parent && (!key || key(directory) !== key(parent));
      return isAliasedParent || optionalLstat(name)?.isSymbolicLink() === true;
    }
  }

  #anchor(file: string, target: string, key?: (file: string) => string): void {
    if (!this.#anchorName(file, target, key)) return;
    // realpath alone loses intermediate links and the destination of a
    // dangling link. Resolve one lexical component at a time, root first.
    const seen = new Set<string>();
    let current = file;
    for (;;) {
      const binding = pathLinkBindings(current).at(-1);
      if (!binding) break;
      const [link, destination] = binding;
      if (seen.has(current)) throw new Error(`Cyclic watch input: ${file}`);
      seen.add(current);
      if (file !== link) this.#anchorName(link, target, key);
      current = normalizeAbsolutePath(
        path.resolve(
          normalizedParentDirectory(link),
          destination,
          path.relative(link, current),
        ),
      );
      if (this.ignores(current)) return;
    }
    // The activated directory already has a direct subscription. Only
    // explicit file inputs need the destination's parent as well.
    if (current !== file && !this.linkedRoots.has(target))
      this.#anchorName(current, target, key);
  }

  install(scope: WorkspaceWatchScope, previous?: WorkspaceWatchScope): void {
    this.scope = scope;
    for (const [directory, { stamp, logical }] of scope.directories) {
      // The same physical handle may have covered only one filename, or
      // served a different logical binding, when this listing was captured.
      if (
        stamp &&
        (this.shouldRefresh ||
          !this.#watches.has(directory) ||
          previous?.directories.get(directory)?.logical !== logical)
      )
        this.#opening.set(directory, stamp);
      this.#subscribe(directory, stamp);
    }
    for (const [physical, logical] of scope.roots) {
      // Observe a linked activation at the link name as well as the real
      // source tree. It can be retargeted without a change to that tree.
      if (physical === logical) {
        continue;
      }

      this.linkedRoots.set(logical, physical);
      this.#anchor(logical, logical);
    }
    for (const file of scope.descriptors) this.observe(file);
  }

  verify(): void {
    for (const [logical, physical] of this.linkedRoots)
      this.#watches.checkRoot(logical, physical);
    for (const [directory, stamp] of this.#opening)
      this.#watches.check(directory, stamp);
    this.#opening.clear();
  }

  ignores(physical: string, logical: string = physical): boolean {
    return (
      this.scope?.ignores(physical, logical) ??
      (isIgnoredWatchPath(physical) || isIgnoredWatchPath(logical))
    );
  }

  observe(raw: string): void {
    const file = normalizeAbsolutePath(raw);
    if (this.observed.has(file) || this.ignores(file)) return;
    const directory = normalizedParentDirectory(file);
    if (
      !this.scope?.directory(directory) ||
      optionalLstat(file)?.isSymbolicLink()
    )
      this.#anchor(file, file);
    this.sources.delete(file);
    this.identities.delete(file);
    this.observed.add(file);
  }

  observeLookups(
    paths: Iterable<ReadonlySet<string>>,
    key: (file: string) => string,
  ): void {
    this.#lookupKey = key;
    this.#memberKeys ??= new Set<string>();
    const members = this.#memberKeys;
    if (members.size === 0 && this.scope) {
      for (const [directory, { logical }] of this.scope.directories) {
        members.add(key(directory));
        if (directory !== logical) members.add(key(logical));
      }
    }
    for (const set of paths) {
      for (const raw of set) {
        if (!path.isAbsolute(raw) || isIgnoredWatchPath(raw)) continue;
        const file = key(raw);
        if (this.#lookupPaths.has(file) || members.has(file)) continue;
        if (!members.has(normalizedParentDirectory(file))) {
          // Probe spellings use the compiler's case policy. A missing
          // candidate needs only the first absent name on an existing parent.
          let physical: string;
          try {
            physical = canonicalProjectedPathSync(raw);
          } catch (error) {
            if (isMissing(error)) continue;
            throw error;
          }
          if (
            this.scope?.excludesLookup(physical) ||
            this.ignores(physical, file)
          )
            continue;
          this.#anchor(raw, raw, key);
        }
        this.#lookupPaths.add(file);
      }
    }
  }

  targets(file: string): ReadonlySet<string> | undefined {
    const exact = this.#anchors.get(file);
    const probes =
      this.#lookupKey && this.#lookupAnchors.get(this.#lookupKey(file));
    return exact && probes ? exact.union(probes) : (exact ?? probes);
  }

  contains(file: string): boolean {
    return (
      this.observed.has(file) ||
      this.sources.has(file) ||
      (this.#lookupKey !== undefined &&
        this.#lookupPaths.has(this.#lookupKey(file)))
    );
  }
}
