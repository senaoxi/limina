import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';

// The graph's source and output observations share a coverage generation.
// Only current discovery can supply its live region authority. Never attach a
// classifier to serialized evidence or infer one from a list of root files.
const regionsByCoverage = new WeakMap<
  SourceConfigCoverageIndex,
  WorkspaceRegionPathIndex
>();

export function bindDeclarationRegions(
  coverage: SourceConfigCoverageIndex,
  regions: WorkspaceRegionPathIndex,
): SourceConfigCoverageIndex {
  regionsByCoverage.set(coverage, regions);
  return coverage;
}

export function inDeclarationRegion(
  coverage: SourceConfigCoverageIndex | undefined,
  file: string,
): boolean | undefined {
  const regions = coverage && regionsByCoverage.get(coverage);
  if (!regions) return undefined;
  const location = regions.classifyPath(file);
  if (location.package === null) return false;
  // Installed trees are skipped by workspace discovery. A link back to an
  // activated package, including a re-entry below a cut, uses its real owner.
  const installed = location.canonicalPath.lastIndexOf('/node_modules/');
  return (
    installed === -1 ||
    installed <
      regions.classifyPath(location.package.directory).canonicalPath.length
  );
}
