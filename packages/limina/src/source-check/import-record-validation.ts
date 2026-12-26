import { isSourceKnipEnabled } from '#config/runner';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import {
  addRelativeImportOwnerProblem,
  addSourceCrossGovernanceBoundaryProblem,
  addSourceImportOutsideActivatedRegionProblem,
} from './import-boundary-findings';
import type {
  CompiledRuntimeModuleRules,
  PackageImportValidationOptions,
} from './source-types';

interface ImportRecordOptions extends PackageImportValidationOptions {
  pathIndex: WorkspaceRegionPathIndex;
  runtimeModuleRules: CompiledRuntimeModuleRules;
}

export function checkRelativeImport(options: ImportRecordOptions): void {
  const { config, importRecord, workspaceLookup, resolvedFilePath } = options;
  if (
    !resolvedFilePath ||
    !(
      config.source?.forbidCrossPackageRelativeImports ??
      isSourceKnipEnabled(config)
    )
  )
    return;

  const sourcePackageScope = workspaceLookup.findNearestPackageScopeInfo(
    importRecord.filePath,
  );
  const targetPackageScope =
    workspaceLookup.findNearestPackageScopeInfo(resolvedFilePath);
  if (
    sourcePackageScope?.packageJsonPath !== targetPackageScope?.packageJsonPath
  ) {
    addRelativeImportOwnerProblem({
      ...options,
      resolvedFilePath,
      sourcePackageScope,
      targetPackageScope,
    });
  }
}

export function checkRegion(options: ImportRecordOptions): void {
  const { pathIndex, resolvedFilePath, workspaceLookup } = options;
  if (!resolvedFilePath) return;
  const boundary = pathIndex.findBoundaryForPath(resolvedFilePath);
  if (boundary) {
    addSourceCrossGovernanceBoundaryProblem({
      ...options,
      boundary,
      resolvedFilePath,
    });
    return;
  }
  if (workspaceLookup.isLocalPathOutsideActivatedRegion(resolvedFilePath)) {
    addSourceImportOutsideActivatedRegionProblem({
      ...options,
      resolvedFilePath,
    });
  }
}
