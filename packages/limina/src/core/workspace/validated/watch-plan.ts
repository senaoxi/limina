import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { normalizedParentDirectory } from '#utils/path';
import path from 'pathe';
import {
  directorySegmentPattern,
  skippedDiscoveryDirectories,
} from '../../discovery-patterns';
import { childNodes, type GovernanceTrieNode } from './governance-trie';

export const ignoredWatchNames: readonly string[] = [
  ...skippedDiscoveryDirectories,
  '.tsbuild',
];

const ignore = directorySegmentPattern(
  ignoredWatchNames,
  process.platform === 'linux' ? 'u' : 'iu',
);

export function isIgnoredWatchPath(file: string): boolean {
  return ignore.test(file);
}

export interface RegionWatchRootSpec {
  readonly rootDir: string;
  // Literal, root-relative output paths. The backend applies the fixed
  // ignoredWatchNames at every depth, independently of these paths.
  readonly ignores: readonly string[];
}

export interface RegionWatchPlan {
  readonly planKey: string;
  readonly roots: readonly RegionWatchRootSpec[];
  readonly membershipDirectories: readonly string[];
  rootFor(directory: string): string | undefined;
}

function collectRoots(
  node: GovernanceTrieNode,
  active: ReadonlyMap<string, string>,
  roots: Map<string, Set<string>>,
): void {
  if (node.owner !== null) {
    // The first owner already stores the complete physical path, including
    // the drive or UNC prefix. Its stream covers re-entry below any cut.
    const root = node.owner.canonicalDirectory;
    if (active.has(root)) roots.set(root, new Set());
    return;
  }
  for (const child of childNodes(node)) collectRoots(child, active, roots);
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
    for (let current = directory; ; ) {
      if (byRoot.has(current)) return current;
      const parent = normalizedParentDirectory(current);
      if (parent === current) return undefined;
      current = parent;
    }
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
    // Internal package cuts can change the gate without changing the stream.
    planKey: analysisHash([ignoredWatchNames, roots]),
  };
}
