import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath, normalizedParentDirectory } from '#utils/path';
import {
  optionalLstat,
  PathBindingReplay,
  pathLinkBindings,
} from '#utils/path-binding';
import {
  type CanonicalProjectedPathCache,
  canonicalProjectedPathSync,
  createCanonicalProjectedPathCache,
} from '#utils/physical-file-identity';
import { type BigIntStats, lstatSync, realpathSync } from 'node:fs';
import path from 'pathe';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import {
  ignoredWatchNames,
  isIgnoredWatchPath,
  type WorkspaceWatchScope,
} from '../core/workspace/validated-context';
import { type DirectoryWatches, hasRootBinding } from './directory-watches';
import type { WatchBindings } from './region-watches';
import type { SourceLinks } from './source-links';

export interface SourceIdentity {
  readonly binding: string;
  readonly hash: string;
  readonly stamp?: string;
}

const flushAnchorConcurrency = 64;

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

interface LookupAnchorCache {
  readonly linkBindings: Map<string, readonly [string, string] | null>;
  readonly parentDirectories: Map<string, string | null>;
  readonly projected: CanonicalProjectedPathCache;
  readonly symlinkNames: Map<string, boolean>;
}

function lastLinkBinding(
  targetPath: string,
  cache: LookupAnchorCache | undefined,
): readonly [string, string] | undefined {
  if (cache === undefined) return pathLinkBindings(targetPath).at(-1);
  const cached = cache.linkBindings.get(targetPath);
  if (cached !== undefined) return cached ?? undefined;
  const binding = pathLinkBindings(targetPath).at(-1);
  cache.linkBindings.set(targetPath, binding ?? null);
  return binding;
}

interface AnchorNameResult {
  readonly follow: boolean;
  readonly isProbeSymlink?: boolean;
  readonly probeRoot?: string;
}

function resolveAnchorDirectory(
  parent: string,
  cache: LookupAnchorCache | undefined,
): string | null {
  if (cache !== undefined) {
    if (cache.projected.absent.has(parent)) return null;
    const cached = cache.parentDirectories.get(parent);
    if (cached !== undefined) return cached;
  }
  let directory: string | null;
  try {
    const resolved = normalizeAbsolutePath(realpathSync.native(parent));
    directory = lstatSync(resolved).isDirectory() ? resolved : null;
  } catch (error) {
    if (!isMissing(error)) throw error;
    directory = null;
  }
  cache?.parentDirectories.set(parent, directory);
  return directory;
}

function isAnchorNameSymlink(
  name: string,
  cache: LookupAnchorCache | undefined,
): boolean {
  if (cache !== undefined) {
    if (cache.projected.absent.has(name)) return false;
    const cached = cache.symlinkNames.get(name);
    if (cached !== undefined) return cached;
  }
  const isSymlink = optionalLstat(name)?.isSymbolicLink() === true;
  cache?.symlinkNames.set(name, isSymlink);
  return isSymlink;
}

// A draft and its predecessor can share handles without sharing input roles.
// Nothing in the resident history alone can authorize a new subscription.
export class WatchInputs {
  readonly #missingMembers = new Set<string>();
  readonly #anchors = new Map<string, Set<string>>();
  readonly #lookupAnchors = new Map<string, Set<string>>();
  #arrivals?: Map<string, string>;
  readonly #opening = new Map<string, string>();
  #memberKeys?: Set<string>;
  readonly #watches: DirectoryWatches;
  readonly #lookupPaths = new Set<string>();
  #lookupKey?: (file: string) => string;
  readonly #anchorNames = new Map<string, Set<string>>();
  readonly #pending = new Set<string>();
  #deferSubscriptions: boolean;
  #planKey?: string;
  #pendingRegions?: () => Promise<void>;
  readonly generation: symbol = Symbol();
  readonly trees: WatchBindings = { regions: new Map(), anchors: new Map() };
  readonly required: Set<string> = new Set<string>();
  readonly observed: Set<string> = new Set<string>();
  sources: Set<string> = new Set<string>();
  sourceLinks?: SourceLinks;
  identities: Map<string, SourceIdentity> = new Map<string, SourceIdentity>();
  readonly extendedDependents: Map<string, Set<string>> = new Map<
    string,
    Set<string>
  >();
  readonly linkedRoots: Map<string, string> = new Map<string, string>();
  scope?: WorkspaceWatchScope;
  readonly shouldRefresh: boolean;

  constructor(
    watches: DirectoryWatches,
    shouldRefresh = false,
    shouldDeferSubscriptions = false,
  ) {
    this.#watches = watches;
    this.shouldRefresh = shouldRefresh;
    this.#deferSubscriptions = shouldDeferSubscriptions;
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
    cache?: LookupAnchorCache,
  ): AnchorNameResult {
    let child = file;
    for (;;) {
      const parent = normalizedParentDirectory(child);
      if (parent === child) return { follow: false };
      const directory = resolveAnchorDirectory(parent, cache);
      if (directory === null) {
        child = parent;
        continue;
      }
      const basename = path.basename(child);
      const name = path.join(directory, basename);
      // Check the exact child, since its parent may be ignored. An ignored
      // link itself is eligible only as a binding of a validated activation.
      const isLink = isAnchorNameSymlink(name, cache);
      if (
        this.ignores(name, child) &&
        !(isLink && this.linkedRoots.has(target))
      )
        return { follow: false };
      this.#subscribe(directory);
      const names = this.#anchorNames.get(directory) ?? new Set<string>();
      if (!names.has(basename)) {
        names.add(basename);
        this.#anchorNames.set(directory, names);
        this.#pending.add(directory);
      }
      // Keep the real directory spelling for Parcel. A compiler probe
      // can use a different case policy, even for its first missing name.
      const anchors = key ? this.#lookupAnchors : this.#anchors;
      const id = key ? key(name) : name;
      const targets = anchors.get(id) ?? new Set<string>();
      targets.add(target);
      anchors.set(id, targets);
      if (isLink) {
        return { follow: true, isProbeSymlink: true, probeRoot: child };
      }
      const isAliasedParent =
        directory !== parent && (!key || key(directory) !== key(parent));
      return isAliasedParent
        ? { follow: true, isProbeSymlink: false, probeRoot: parent }
        : { follow: false };
    }
  }

  #anchor(
    file: string,
    target: string,
    key?: (file: string) => string,
    cache?: LookupAnchorCache,
  ): void {
    const initial = this.#anchorName(file, target, key, cache);
    if (!initial.follow) return;
    // realpath alone loses intermediate links and the destination of a
    // dangling link. Resolve one lexical component at a time, root first.
    const seen = new Set<string>();
    let current = file;
    let probeRoot = initial.probeRoot;
    let isProbeSymlink = initial.isProbeSymlink === true;
    for (;;) {
      const binding = lastLinkBinding(probeRoot ?? current, cache);
      if (!binding) break;
      const [link, destination] = binding;
      if (seen.has(current)) throw new Error(`Cyclic watch input: ${file}`);
      seen.add(current);
      if (file !== link) this.#anchorName(link, target, key, cache);
      const resolvedLinkParent = normalizeAbsolutePath(
        path.resolve(normalizedParentDirectory(link), destination),
      );
      current = normalizeAbsolutePath(
        path.resolve(resolvedLinkParent, path.relative(link, current)),
      );
      if (!this.linkedRoots.has(target) && this.ignores(current)) return;
      if (probeRoot === undefined) continue;
      if (probeRoot === link) {
        probeRoot = isProbeSymlink ? undefined : resolvedLinkParent;
        isProbeSymlink = false;
      } else if (probeRoot.startsWith(`${link}/`)) {
        probeRoot = normalizeAbsolutePath(
          path.resolve(resolvedLinkParent, path.relative(link, probeRoot)),
        );
      } else {
        probeRoot = undefined;
        isProbeSymlink = false;
      }
    }
    // The active region already covers its physical directory. Only
    // explicit file inputs need the destination's parent as well.
    if (current !== file && !this.linkedRoots.has(target))
      this.#anchorName(current, target, key, cache);
  }

  #retargetedLinks(file: string): Set<string> | undefined {
    if (this.linkedRoots.size === 0 || process.platform === 'linux')
      return undefined;
    const basename = path.basename(file);
    if (!isIgnoredWatchPath(basename)) return undefined;
    const directory = normalizedParentDirectory(file);
    const names = this.#anchorNames.get(directory);
    if (!names) return undefined;
    const folded = basename.toLowerCase();
    const changed = new Set<string>();
    for (const name of names) {
      if (name.toLowerCase() !== folded) continue;
      const targets = this.#anchors.get(path.join(directory, name));
      if (!targets) continue;
      for (const target of targets) {
        const physical = this.linkedRoots.get(target);
        if (physical && !hasRootBinding(target, physical)) changed.add(target);
      }
    }
    return changed;
  }

  // Parcel has attached inotify to this exact directory before delivering
  // create. Never infer that a populated directory's descendants are covered.
  noteArrival(file: string, entry: BigIntStats): void {
    // Bound pending proofs like the journal. Missing evidence only triggers
    // a conservative refresh, never a limit on subscription coverage.
    this.#arrivals ??= new Map();
    if (entry.ino && this.#arrivals.size < 4096)
      this.#arrivals.set(file, `${entry.dev}:${entry.ino}:`);
  }

  async install(
    scope: WorkspaceWatchScope,
    previous: WatchInputs,
    isActive: () => boolean,
    workspaceRoot?: string,
  ): Promise<void> {
    this.scope = scope;
    if (workspaceRoot) this.observe(path.join(workspaceRoot, 'knip.json'));
    const reopen = new Set<string>();
    for (const [directory, { stamp, logical }] of scope.directories) {
      // The same physical handle may have covered only one filename, or
      // served a different logical binding, when this listing was captured.
      if (
        stamp &&
        (this.shouldRefresh ||
          !this.#watches.has(directory) ||
          previous.scope?.directories.get(directory)?.logical !== logical)
      )
        this.#opening.set(directory, stamp);
      // Inotify registers only the first directory in a moved-in tree.
      // Rebuild that region once when new descendants are admitted.
      if (
        process.platform === 'linux' &&
        previous.scope &&
        !this.#watches.has(directory)
      ) {
        const arrival = previous.#arrivals?.get(directory);
        if (!arrival || !stamp?.startsWith(arrival) || this.shouldRefresh) {
          const root = scope.plan.rootFor(directory);
          if (root && previous.trees.regions.has(root)) reopen.add(root);
        }
      }
      this.#subscribe(directory, stamp);
    }
    for (const [physical, logical] of scope.roots) {
      // A re-entering package can lose an unowned ancestor. Keep those
      // identities for moves only, without admitting their files or adding
      // a subscription below the first owner.
      const top = scope.plan.rootFor(physical);
      if (top && top !== physical) {
        for (
          let parent = normalizedParentDirectory(physical);
          parent !== top && !this.required.has(parent);
          parent = normalizedParentDirectory(parent)
        )
          this.#subscribe(parent);
      }
      // Observe a linked activation at the link name as well as the real
      // source tree. It can be retargeted without a change to that tree.
      if (physical === logical) {
        continue;
      }

      this.linkedRoots.set(logical, physical);
      this.#anchor(logical, logical);
    }
    const bindings = new Map<string, string[]>();
    for (const file of this.#anchors.keys()) {
      if (!isIgnoredWatchPath(path.basename(file))) continue;
      const root = scope.plan.rootFor(normalizedParentDirectory(file));
      if (!root) continue;
      const paths = bindings.get(root) ?? [];
      paths.push(path.relative(root, file));
      bindings.set(root, paths);
    }
    for (const paths of bindings.values()) paths.sort(compareCodeUnits);
    this.#planKey = analysisHash([
      ignoredWatchNames,
      scope.plan.roots,
      scope.plan.roots.map(({ rootDir }) => bindings.get(rootDir)),
    ]);
    const installRegions = async () => {
      if (
        this.#planKey === previous.#planKey &&
        !this.shouldRefresh &&
        reopen.size === 0 &&
        previous.trees.regions.size === scope.plan.roots.length &&
        this.#watches.canReuse(previous.trees.regions)
      ) {
        this.trees.regions = previous.trees.regions;
      } else {
        await Promise.all(
          scope.plan.roots.map(async ({ rootDir: root, ignores }) => {
            const links = bindings.get(root);
            const tree = await this.#watches.open(
              {
                root,
                kind: 'region',
                names: new Set(ignores),
                ...(links && { links }),
                shouldReopen: reopen.has(root),
              },
              isActive,
            );
            this.trees.regions.set(root, tree);
          }),
        );
      }
      if (!isActive())
        throw new AnalysisInputDriftError(
          scope.roots.keys().next().value ?? '',
        );
    };
    if (this.#deferSubscriptions) this.#pendingRegions = installRegions;
    else await installRegions();
    for (const file of scope.descriptors) this.observe(file);
    // Keep an exact restoration probe while a former member directory remains.
    // A deleted directory will be rediscovered at the next workspace admission.
    const active = new Set(scope.roots.values());
    const prior = new Set(previous.scope?.roots.values());
    for (const root of prior.union(previous.#missingMembers)) {
      if (active.has(root)) continue;
      const file = path.join(root, 'package.json');
      if (optionalLstat(file) || !optionalLstat(root)) continue;
      this.#missingMembers.add(root);
      this.observe(file);
    }
    await this.flush(isActive);
  }

  forget(directory: string): void {
    this.#arrivals?.delete(directory);
    this.trees.regions.delete(directory);
    this.trees.anchors.delete(directory);
    this.required.delete(directory);
  }

  get hasPending(): boolean {
    return this.#pending.size > 0;
  }

  async prepare(isActive: () => boolean): Promise<void> {
    if (!isActive())
      throw new AnalysisInputDriftError(
        this.required.values().next().value ?? '',
      );
    await this.#pendingRegions?.();
    this.#pendingRegions = undefined;
    this.#deferSubscriptions = false;
    await this.flush(isActive);
  }

  async flush(isActive: () => boolean): Promise<void> {
    if (this.#deferSubscriptions) return;
    while (this.#pending.size > 0) {
      const directoriesToOpen: {
        directory: string;
        names: Set<string>;
        sourceNames: Set<string>;
      }[] = [];

      for (const directory of this.#pending) {
        // Even a cut's descriptor is covered by the top-level stream.
        if (this.scope?.plan.rootFor(directory)) {
          this.#pending.delete(directory);
          continue;
        }
        const sourceNames = this.#anchorNames.get(directory)!;
        directoriesToOpen.push({
          directory,
          names: new Set(sourceNames),
          sourceNames,
        });
      }

      if (directoriesToOpen.length === 0) return;

      if (directoriesToOpen.length === 1) {
        const { directory, names, sourceNames } = directoriesToOpen[0]!;
        const tree = await this.#watches.open(
          {
            root: directory,
            kind: 'anchor',
            names,
          },
          isActive,
        );
        this.trees.anchors.set(directory, tree);
        if (sourceNames.size === names.size) {
          this.#pending.delete(directory);
        }
        continue;
      }

      let nextIndex = 0;
      let active = 0;
      let failure: { error: unknown } | undefined;
      const isStillActive = (): boolean => failure === undefined && isActive();
      const completed = Promise.withResolvers<void>();

      const runOne = async (
        item: (typeof directoriesToOpen)[number],
      ): Promise<void> => {
        try {
          const tree = await this.#watches.open(
            {
              root: item.directory,
              kind: 'anchor',
              names: item.names,
            },
            isStillActive,
          );
          this.trees.anchors.set(item.directory, tree);
          if (item.sourceNames.size === item.names.size) {
            this.#pending.delete(item.directory);
          }
        } catch (error) {
          failure ??= { error };
        } finally {
          active -= 1;
          schedule();
        }
      };

      const schedule = (): void => {
        if (failure === undefined) {
          while (active < flushAnchorConcurrency) {
            const item = directoriesToOpen[nextIndex];
            if (item === undefined) break;
            nextIndex += 1;
            active += 1;
            runOne(item);
          }
        }
        if (active > 0) return;
        if (failure === undefined) completed.resolve();
        else completed.reject(failure.error);
      };

      schedule();
      await completed.promise;
    }
  }

  verify(): void {
    if (this.#deferSubscriptions || this.#pendingRegions)
      throw new AnalysisInputDriftError(
        this.required.values().next().value ?? '',
      );
    const pending = this.#pending.values().next().value;
    if (pending) throw new AnalysisInputDriftError(pending);
    for (const [logical, physical] of this.linkedRoots)
      this.#watches.checkRoot(logical, physical);
    this.sourceLinks?.verify();
    for (const [directory, stamp] of this.#opening)
      this.#watches.check(directory, stamp);
    const changed = this.scope?.changedArrival();
    if (changed) throw new AnalysisInputDriftError(changed);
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
    shouldFollowMemberLinks = false,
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
    const anchorCache: LookupAnchorCache = {
      linkBindings: new Map(),
      parentDirectories: new Map(),
      projected: createCanonicalProjectedPathCache(),
      symlinkNames: new Map(),
    };
    new PathBindingReplay({
      reuseAbsentListings: true,
      reuseLeafBindings: true,
    }).run(() => {
      for (const set of paths) {
        for (const raw of set) {
          if (
            !path.isAbsolute(raw) ||
            (this.scope?.ignoresName(raw) ?? isIgnoredWatchPath(raw))
          )
            continue;
          const file = key(raw);
          const isKnown = this.#lookupPaths.has(file);
          if (members.has(file) || (isKnown && !shouldFollowMemberLinks))
            continue;
          if (members.has(key(normalizedParentDirectory(file)))) {
            // A project probe may already own the lexical name. A later
            // resource read also needs the destination when that name is a link.
            this.#lookupPaths.add(file);
            if (
              !shouldFollowMemberLinks ||
              !isAnchorNameSymlink(raw, anchorCache)
            )
              continue;
          } else if (isKnown) continue;
          // Probe spellings use the compiler's case policy. A missing
          // candidate needs only the first absent name on an existing parent.
          let physical: string;
          try {
            physical = canonicalProjectedPathSync(raw, anchorCache.projected);
          } catch (error) {
            if (isMissing(error)) continue;
            throw error;
          }
          if (
            this.scope?.excludesLookup(physical, raw) ??
            this.ignores(physical, raw)
          )
            continue;
          this.#anchor(raw, raw, key, anchorCache);
          this.#lookupPaths.add(file);
        }
      }
    });
  }

  targets(file: string): ReadonlySet<string> | undefined {
    const exact = this.#anchors.get(file) ?? this.#retargetedLinks(file);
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
