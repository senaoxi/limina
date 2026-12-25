import type { ResolvedLiminaInputs } from '#config/runner';
import { normalizeAbsolutePath } from '#utils/path';
import { getAncestorDirectories } from '../../lookup/shared';
import type { CompiledExclusionRule } from '../exclusions';
import type { WorkspacePackageIdentity } from '../types';
import type { DirectoryReplay, PackageIslandCollection } from './types';
import { walkPackageIsland } from './walk';

// Index package cuts once by path depth instead of comparing every pair of
// packages. Physical descendants can differ from the lexical workspace tree.
function indexDescendants(roots: readonly string[]): Map<string, Set<string>> {
  const index = new Map(roots.map((root) => [root, new Set<string>()]));
  for (const root of roots) {
    for (const parent of getAncestorDirectories(root)) {
      if (parent !== root) index.get(parent)?.add(root);
    }
  }
  return index;
}

function createIslandResult(): PackageIslandCollection {
  return {
    boundaries: [],
    descriptors: [],
    extendedScopes: [],
    descriptorStamps: new Map(),
    sourceCandidates: [],
    sourceDirectories: [],
    workspaceBoundaries: [],
  };
}

export async function collectPackageIslands(options: {
  identities: readonly WorkspacePackageIdentity[];
  config: ResolvedLiminaInputs;
  rules: readonly CompiledExclusionRule[];
  replay?: DirectoryReplay;
  workspacePackageRoots: ReadonlySet<string>;
}): Promise<PackageIslandCollection[]> {
  const roots = options.identities.map(({ package: owner }) =>
    normalizeAbsolutePath(owner.directory),
  );
  const children = indexDescendants(roots);
  const canonical = indexDescendants(
    options.identities.map(({ canonicalDirectory }) => canonicalDirectory),
  );
  return Promise.all(
    options.identities.map(async ({ canonicalDirectory }, index) => {
      const ownerRootDirectory = roots[index]!;
      const result = createIslandResult();
      await walkPackageIsland(
        {
          canonicalChildRoots: canonical.get(canonicalDirectory)!,
          childRoots: children.get(ownerRootDirectory)!,
          config: options.config,
          ownerRootDir: ownerRootDirectory,
          result,
          rules: options.rules,
          replay: options.replay,
          workspacePackageRoots: options.workspacePackageRoots,
        },
        ownerRootDirectory,
        true,
      );
      return result;
    }),
  );
}
