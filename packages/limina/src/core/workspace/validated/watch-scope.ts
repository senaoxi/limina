import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  normalizedBaseName,
  normalizedParentDirectory,
} from '#utils/path';
import { readdirSync } from 'node:fs';
import path from 'pathe';
import { tsconfigNamePattern } from '../../tsconfig/config-paths';
import type { DirectoryReplay } from './descriptors/types';
import type { WorkspaceRegionPathIndex } from './path-index';
import {
  boundDirectoryListings,
  findSourceInventory,
  isJavaScriptCandidate,
  isSourceCandidate,
} from './source-inventory';
import type { ValidatedWorkspaceContext } from './types';
import type { RegionWatchPlan } from './watch-plan';

export interface RegionDirectory {
  readonly logical: string;
  readonly stamp: string | undefined;
}

export interface WorkspaceSourceLink {
  readonly file: string;
  readonly spelling: string;
  readonly target: string;
  readonly manifest: string;
  readonly root: string;
}

// The island walk already visited empty directories and stopped at package
// cuts. Project only those listings onto the final output and ownership trie.
// Never infer a parent subscription from two unrelated activations.
export class WorkspaceWatchScope {
  readonly #excluded = new Set<string>();
  readonly #aliases = new Map<string, string>();
  readonly #index: WorkspaceRegionPathIndex;
  readonly #arrivals = new Map<string, Set<string>>();

  readonly directories: Map<string, RegionDirectory> = new Map<
    string,
    RegionDirectory
  >();
  readonly descriptors: Set<string> = new Set<string>();
  readonly roots: Map<string, string> = new Map<string, string>();
  readonly plan: RegionWatchPlan;
  readonly listings: DirectoryReplay['previous'];

  constructor(
    context: ValidatedWorkspaceContext,
    index: WorkspaceRegionPathIndex,
    previous?: WorkspaceWatchScope,
  ) {
    this.#index = index;
    this.listings = boundDirectoryListings(context.descriptorStamps);
    const active = new Set(
      context.packages.map((package_) => package_.directory),
    );
    for (const package_ of context.rawPackages) {
      if (!active.has(package_.directory))
        this.#excluded.add(package_.directory);
    }
    for (const boundary of context.boundaries) {
      if (boundary.kind === 'package-scope' && boundary.excluded)
        this.#excluded.add(boundary.rootDir);
    }
    for (const {
      canonicalDirectory,
      package: owner,
    } of context.packageIdentities) {
      const root = normalizeAbsolutePath(owner.directory);
      if (index.classifyPhysicalPath(canonicalDirectory, root).output) continue;
      const island = findSourceInventory(context.descriptorStamps, root);
      if (!island)
        throw new Error('Missing validated workspace directory inventory.');
      this.roots.set(canonicalDirectory, root);
      const prior = this.#arrivals.size;
      for (const logical of island.sourceDirectories) {
        const directory =
          root === canonicalDirectory
            ? logical
            : path.join(canonicalDirectory, path.relative(root, logical));
        if (this.classifyEvent(directory, logical) !== 'member') continue;
        if (logical !== directory) this.#aliases.set(logical, directory);
        this.directories.set(directory, {
          logical,
          stamp: island.descriptorStamps.get(logical),
        });
        if (
          previous &&
          previous.directories.get(directory)?.logical !== logical
        )
          this.#arrivals.set(logical, new Set());
      }
      if (prior !== this.#arrivals.size) {
        for (const file of island.sourceCandidates)
          this.#arrivals
            .get(normalizedParentDirectory(file))
            ?.add(normalizedBaseName(file));
      }
    }
    this.plan = index.buildWatchPlan(
      context.outputRoots,
      this.roots,
      this.directories
        .values()
        .map(({ logical }) => logical)
        .toArray(),
    );
    for (const candidate of context.descriptorCandidates) {
      // Membership discovery reads the workspace declaration separately.
      // A nested declaration can still introduce a local structural cut.
      if (
        candidate.kind === 'pnpm-workspace' &&
        candidate.rootDir === candidate.ownerDirectory
      )
        continue;
      if (
        this.#excluded.has(candidate.rootDir) ||
        this.ignores(candidate.canonicalPath, candidate.path)
      )
        continue;
      this.descriptors.add(candidate.path);
    }
  }

  #watchLocation(physical: string, logical: string) {
    const location =
      this.ignoresName(physical) ||
      (logical !== physical && this.ignoresName(logical))
        ? undefined
        : this.#index.classifyPhysicalPath(physical, logical);
    return location?.output ? undefined : location;
  }

  ignoresName(file: string): boolean {
    return this.#index.ignoresWatchName(file);
  }

  // An active parent can have a child at a package cut. Use the physical
  // event path even when the entry has already disappeared from disk.
  classifyEvent(
    physical: string,
    logical: string,
  ): 'ignored' | 'member' | 'outside' {
    const location = this.#watchLocation(physical, logical);
    if (!location) return 'ignored';
    return location.package ? 'member' : 'outside';
  }

  ignores(physical: string, logical: string = physical): boolean {
    return this.classifyEvent(physical, logical) === 'ignored';
  }

  // Exact resolution probes may be outside a region. Do not turn the
  // excluded part of the workspace into a second source subscription.
  excludesLookup(file: string, logical: string = file): boolean {
    const location = this.#watchLocation(file, logical);
    if (!location) return true;
    if (location.package) return false;
    if (location.boundary) return true;
    for (let parent = normalizedParentDirectory(file); ; ) {
      if (this.#excluded.has(parent) && parent !== this.#index.rootDir)
        return true;
      const next = normalizedParentDirectory(parent);
      if (next === parent) return false;
      parent = next;
    }
  }

  directory(path: string): string | undefined {
    return this.directories.has(path) ? path : this.#aliases.get(path);
  }

  // A Linux directory can acquire a new file in the same timestamp tick as
  // discovery. Replay only the regular source names of arriving directories.
  changedArrival(): string | undefined {
    for (const [logical, expected] of this.#arrivals) {
      const directory = this.directory(logical)!;
      const entries = readdirSync(directory, { withFileTypes: true });
      let count = 0;
      for (const entry of entries) {
        if (!entry.isFile() || !isSourceCandidate(entry.name)) continue;
        if (!expected.has(entry.name)) return logical;
        count++;
      }
      if (count !== expected.size) return logical;
    }
    this.#arrivals.clear();
    return undefined;
  }

  sourceScope(physical: string): string | undefined {
    return this.classifyEvent(physical, physical) === 'member'
      ? this.#index.packageScopes.forFile(physical)
      : undefined;
  }

  // Remove the package-root translation already handled by the Region stream.
  // Only a remaining difference needs a per-source reverse mapping.
  sourceLink(
    file: string,
    index: WorkspaceRegionPathIndex = this.#index,
  ): WorkspaceSourceLink | undefined {
    const location = index.sourceAlias(file);
    if (!location?.package || location.output) return undefined;
    const owner = location.package.directory;
    const physical = this.#aliases.get(owner);
    const spelling =
      physical && isPathInsideDirectory(file, owner)
        ? path.join(physical, path.relative(owner, file))
        : file;
    const target = location.canonicalPath;
    if (spelling === target) return undefined;
    const manifest = this.sourceScope(spelling);
    if (!manifest || manifest !== this.sourceScope(target)) return undefined;
    const root = this.directory(path.dirname(manifest));
    return !root || !isPathInsideDirectory(spelling, root)
      ? undefined
      : { file, spelling, target, manifest, root };
  }

  acceptsChild(parent: string, name: string): boolean {
    const directory = this.directory(parent);
    return directory
      ? isSourceCandidate(name) ||
          // allowJs members can change ancestor reachability without
          // changing the inventory of files requiring Proof coverage.
          isJavaScriptCandidate(name) ||
          tsconfigNamePattern.test(name) ||
          name === 'package.json' ||
          (name === 'pnpm-workspace.yaml' && !this.roots.has(directory))
      : false;
  }
}
