import { isNativeTypeScriptProjectInput } from '#checkers';
import { inDeclarationRegion } from '../declaration-governance/regions';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import { getEffectiveImporterRoots } from '../typescript-semantic/effective-roots';
import type { NativeContextRecord, ProjectRecord } from './contracts';
import { analysisHash } from './identity';
export function isCurrentContextShape(
  project: TypeScriptSemanticProject,
  candidate: { record: NativeContextRecord; state: ProjectRecord },
): boolean {
  return (
    isCurrentContextShapeWithoutCoverage(project, candidate) &&
    hasCurrentCoverage(project, candidate.record)
  );
}
export function isCurrentContextShapeWithoutCoverage(
  project: TypeScriptSemanticProject,
  candidate: { record: NativeContextRecord; state: ProjectRecord },
): boolean {
  const roots = getEffectiveImporterRoots(project).filter(
    isNativeTypeScriptProjectInput,
  );
  return [
    analysisHash(roots) === analysisHash(candidate.state.roots),
    (project.admissionMode === 'coverage-bounded') ===
      (candidate.record.native !== undefined),
    hasCurrentStagedOutput(project, candidate.record),
    hasCurrentBoundary(project, candidate.record),
  ].every(Boolean);
}
export function hasCurrentBoundary(
  project: TypeScriptSemanticProject,
  record: NativeContextRecord,
): boolean {
  const boundary = project.workspaceSourceBoundary;
  return record.boundary.every(
    ([file, allowed]) =>
      (record.native === undefined
        ? boundary.has(file)
        : inDeclarationRegion(boundary.sourceConfigCoverage, file)) === allowed,
  );
}
export function hasCurrentStagedOutput(
  project: TypeScriptSemanticProject,
  record: NativeContextRecord,
): boolean {
  const staged = record.native?.stagedOutput;
  return project.stagedOutputIdentity === undefined
    ? staged === undefined
    : staged?.identity === project.stagedOutputIdentity &&
        staged.files.every((file) => project.virtualFiles?.has(file));
}
function hasCurrentCoverage(
  project: TypeScriptSemanticProject,
  record: NativeContextRecord,
): boolean {
  return project.admissionMode === 'coverage-bounded'
    ? record.native?.boundaryIdentity ===
        project.workspaceSourceBoundary.identity
    : record.native === undefined;
}
