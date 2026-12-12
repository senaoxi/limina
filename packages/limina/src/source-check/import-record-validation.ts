import {
  isPackageImportSpecifier,
  isRelativeSpecifier,
} from '#utils/module-specifier';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import { addBarePackageImportProblems } from './bare-package-imports';
import {
  addRelativeImportOwnerProblem,
  addSourceCrossGovernanceBoundaryProblem,
  addSourceImportOutsideActivatedRegionProblem,
} from './import-boundary-findings';
import { addPackageImportProblem } from './package-import-validator';
import type {
  CompiledRuntimeModuleRules,
  PackageImportValidationOptions,
} from './source-types';

interface ImportRecordOptions extends PackageImportValidationOptions {
  pathIndex: WorkspaceRegionPathIndex;
  runtimeModuleRules: CompiledRuntimeModuleRules;
}

function checkRelativeImport(options: ImportRecordOptions): void {
  const { config, importRecord, workspaceLookup, resolvedFilePath } = options;
  if (!resolvedFilePath || !config.source?.forbidCrossPackageRelativeImports)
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

export function addImportRecordProblems(options: ImportRecordOptions): void {
  const { importRecord, pathIndex, resolvedFilePath, workspaceLookup } =
    options;
  if (resolvedFilePath) {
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
      return;
    }
  }

  if (
    importRecord.kind === 'triple-slash-path' ||
    isRelativeSpecifier(importRecord.specifier)
  ) {
    checkRelativeImport(options);
  } else if (isPackageImportSpecifier(importRecord.specifier)) {
    addPackageImportProblem(options);
  } else {
    addBarePackageImportProblems(options);
  }
}
