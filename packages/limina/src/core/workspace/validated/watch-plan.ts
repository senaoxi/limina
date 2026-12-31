import { compareCodeUnits } from '#utils/collections';
import path from 'pathe';
import {
  directorySegmentPattern,
  skippedDiscoveryDirectories,
} from '../../discovery-patterns';
import {
  childNodes,
  findCoveringRoot,
  type GovernanceTrieNode,
} from './governance-trie';

export const ignoredWatchNames: readonly string[] = [
  ...skippedDiscoveryDirectories,
  '.tsbuild',
];

export const ignoredWatchDirectory: RegExp =
  directorySegmentPattern(ignoredWatchNames);

export function isIgnoredWatchPath(file: string): boolean {
  return ignoredWatchDirectory.test(file);
}

export interface RegionWatchRootSpec {
  readonly rootDir: string;
  // Literal, root-relative output paths. The backend applies the fixed
  // ignoredWatchNames at every depth, independently of these paths.
  readonly ignores: readonly string[];
}

export interface RegionWatchPlan {
  readonly roots: readonly RegionWatchRootSpec[];
  readonly membershipDirectories: readonly string[];
  rootFor(directory: string): string | undefined;
}

function collectRoots(
  node: GovernanceTrieNode,
  active: ReadonlyMap<string, string>,
  roots: Map<string, Set<string>>,
  isCovered = false,
): void {
  for (const child of childNodes(node)) {
    // A parent stream stops at an ignored segment, even when a deeper
    // package is independently active.
    let isChildCovered = isCovered && !isIgnoredWatchPath(child.segment);
    if (!isChildCovered && child.owner && child.owner !== node.owner) {
      const root = child.owner.canonicalDirectory;
      if (active.has(root)) {
        roots.set(root, new Set());
        isChildCovered = true;
      }
    }
    collectRoots(child, active, roots, isChildCovered);
  }
}

export function buildRegionWatchPlan(
  trie: GovernanceTrieNode,
  active: ReadonlyMap<string, string>,
  outputs: Iterable<string>,
  membershipDirectories: readonly string[],
): RegionWatchPlan {
  const byRoot = new Map<string, Set<string>>();
  collectRoots(trie, active, byRoot);
  function rootFor(directory: string): string | undefined {
    return findCoveringRoot(directory, ignoredWatchDirectory, (current) =>
      byRoot.has(current),
    );
  }
  for (const output of outputs) {
    const root = rootFor(output);
    if (root && output !== root)
      byRoot.get(root)!.add(path.relative(root, output));
  }
  const roots = Array.from(byRoot, ([root, paths]) => ({
    rootDir: root,
    ignores: [...paths].sort(compareCodeUnits),
  })).sort((a, b) => compareCodeUnits(a.rootDir, b.rootDir));
  return {
    roots,
    rootFor,
    membershipDirectories,
  };
}
