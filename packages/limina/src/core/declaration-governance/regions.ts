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

export function hasDeclarationRegions(
  coverage: SourceConfigCoverageIndex,
): boolean {
  return regionsByCoverage.has(coverage);
}

export function inDeclarationRegion(
  coverage: SourceConfigCoverageIndex | undefined,
  file: string,
): boolean | undefined {
  const regions = coverage && regionsByCoverage.get(coverage);
  return regions?.isInsideSourceRegion(file);
}
