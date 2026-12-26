import { normalizeAbsolutePath, normalizedParentDirectory } from '#utils/path';
import path from 'pathe';
import { tsconfigNamePattern } from '../../tsconfig/config-paths';
import type { WorkspaceRegionPathIndex } from './path-index';
import { findSourceInventory, isSourceCandidate } from './source-inventory';
import type { ValidatedWorkspaceContext } from './types';
import { isIgnoredWatchPath, type RegionWatchPlan } from './watch-plan';

export interface RegionDirectory {
  readonly logical: string;
  readonly stamp: string | undefined;
}

// The island walk already visited empty directories and stopped at package
// cuts. Project only those listings onto the final output and ownership trie.
// Never infer a parent subscription from two unrelated activations.
export class WorkspaceWatchScope {
  readonly #excluded = new Set<string>();
  readonly #aliases = new Map<string, string>();
  readonly #index: WorkspaceRegionPathIndex;

  readonly directories: Map<string, RegionDirectory> = new Map<
    string,
    RegionDirectory
  >();
  readonly descriptors: Set<string> = new Set<string>();
  readonly roots: Map<string, string> = new Map<string, string>();
  readonly plan: RegionWatchPlan;

  constructor(
    context: ValidatedWorkspaceContext,
    index: WorkspaceRegionPathIndex,
  ) {
    this.#index = index;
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
      if (this.ignores(canonicalDirectory, root)) continue;
      const island = findSourceInventory(context.descriptorStamps, root);
      if (!island)
        throw new Error('Missing validated workspace directory inventory.');
      this.roots.set(canonicalDirectory, root);
      for (const logical of island.sourceDirectories) {
        const directory =
          root === canonicalDirectory
            ? logical
            : path.join(canonicalDirectory, path.relative(root, logical));
        if (isIgnoredWatchPath(directory) || isIgnoredWatchPath(logical))
          continue;
        const location = index.classifyPhysicalPath(directory, logical);
        if (location.output || location.package === null) continue;
        if (logical !== directory) this.#aliases.set(logical, directory);
        this.directories.set(directory, {
          logical,
          stamp: island.descriptorStamps.get(logical),
        });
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
      // A member's own workspace declaration selects packages only at bind.
      // Inside the member it can instead introduce a local structural cut.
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

  // An active parent can have a child at a package cut. Use the physical
  // event path even when the entry has already disappeared from disk.
  classifyEvent(
    physical: string,
    logical: string,
  ): 'ignored' | 'member' | 'outside' {
    if (
      isIgnoredWatchPath(physical) ||
      (logical !== physical && isIgnoredWatchPath(logical))
    )
      return 'ignored';
    const location = this.#index.classifyPhysicalPath(physical, logical);
    if (location.output) return 'ignored';
    return location.package ? 'member' : 'outside';
  }

  ignores(physical: string, logical: string = physical): boolean {
    return this.classifyEvent(physical, logical) === 'ignored';
  }

  // Exact resolution probes may be outside a region. Do not turn the
  // excluded part of the workspace into a second source subscription.
  excludesLookup(file: string): boolean {
    if (this.ignores(file)) return true;
    const location = this.#index.classifyPhysicalPath(file);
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

  acceptsChild(parent: string, name: string): boolean {
    const directory = this.directory(parent);
    return directory
      ? isSourceCandidate(name) ||
          // allowJs members can change ancestor reachability without
          // changing the inventory of files requiring Proof coverage.
          /\.(?:[cm]?js|jsx)$/iu.test(name) ||
          tsconfigNamePattern.test(name) ||
          name === 'package.json' ||
          (name === 'pnpm-workspace.yaml' && !this.roots.has(directory))
      : false;
  }
}
