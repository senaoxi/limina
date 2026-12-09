import type { ResolvedLiminaConfig } from '#config/runner';
import type { ImportRecord, ProjectInfo } from '#core/import-graph/context';
import {
  getPackageRootSpecifier,
  type PackageOwner,
  type WorkspacePackage,
} from '#core/workspace/actions';
import {
  isPackageImportSpecifier,
  isRelativeSpecifier,
} from '#utils/module-specifier';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import {
  addBarePackageImportProblems,
  shouldSkipBarePackageAuthorization,
} from './bare-package-imports';
import type { SourceFinding } from './findings';
import {
  addRelativeImportOwnerProblem,
  addSourceCrossGovernanceBoundaryProblem,
  addSourceImportOutsideActivatedRegionProblem,
} from './import-boundary-findings';
import { addPackageImportProblem } from './package-import-validator';
import type {
  CompiledImportAuthorityAllowRule,
  CompiledRuntimeModuleRules,
} from './source-types';

interface ImportRecordOptions {
  config: ResolvedLiminaConfig;
  filePath: string;
  importAuthorityAllowRules: CompiledImportAuthorityAllowRule[];
  importRecord: ImportRecord;
  owner: PackageOwner;
  packages: WorkspacePackage[];
  pathIndex: WorkspaceRegionPathIndex;
  findings: SourceFinding[];
  project: ProjectInfo;
  rootPackage: WorkspacePackage | null;
  runtimeModuleRules: CompiledRuntimeModuleRules;
  workspaceLookup: WorkspaceLookupIndex;
  resolvedFilePath: string | null;
}

function isAddOutsideActivatedRegionProblem(options: {
  base: ImportRecordOptions;
  resolvedFilePath: string;
}): boolean {
  if (
    !options.base.workspaceLookup.isLocalPathOutsideActivatedRegion(
      options.resolvedFilePath,
    )
  ) {
    return false;
  }

  addSourceImportOutsideActivatedRegionProblem({
    config: options.base.config,
    importRecord: options.base.importRecord,
    owner: options.base.owner,
    findings: options.base.findings,
    resolvedFilePath: options.resolvedFilePath,
  });
  return true;
}

function isAddBoundaryProblemIfNeeded(options: {
  base: ImportRecordOptions;
  resolvedFilePath: string | null;
}): boolean {
  if (!options.resolvedFilePath) {
    return false;
  }

  const boundary = options.base.pathIndex.findBoundaryForPath(
    options.resolvedFilePath,
  );
  if (!boundary) {
    return isAddOutsideActivatedRegionProblem({
      base: options.base,
      resolvedFilePath: options.resolvedFilePath,
    });
  }

  addSourceCrossGovernanceBoundaryProblem({
    boundary,
    config: options.base.config,
    importRecord: options.base.importRecord,
    owner: options.base.owner,
    findings: options.base.findings,
    resolvedFilePath: options.resolvedFilePath,
  });
  return true;
}

function hasSamePackageScope(options: {
  filePath: string;
  resolvedFilePath: string;
  workspaceLookup: WorkspaceLookupIndex;
}): boolean {
  const sourceScope = options.workspaceLookup.findNearestPackageScopeInfo(
    options.filePath,
  );
  const targetScope = options.workspaceLookup.findNearestPackageScopeInfo(
    options.resolvedFilePath,
  );

  return sourceScope?.packageJsonPath === targetScope?.packageJsonPath;
}

function addRelativeImportProblems(options: {
  config: ResolvedLiminaConfig;
  filePath: string;
  findings: SourceFinding[];
  importRecord: ImportRecord;
  owner: PackageOwner;
  resolvedFilePath: string | null;
  workspaceLookup: WorkspaceLookupIndex;
}): void {
  if (
    !options.config.source?.forbidCrossPackageRelativeImports ||
    !options.resolvedFilePath
  ) {
    return;
  }

  const context = { ...options, resolvedFilePath: options.resolvedFilePath };
  if (hasSamePackageScope(context)) {
    return;
  }

  addRelativeImportOwnerProblem({
    config: context.config,
    findings: context.findings,
    importRecord: context.importRecord,
    owner: context.owner,
    resolvedFilePath: context.resolvedFilePath,
    sourcePackageScope: context.workspaceLookup.findNearestPackageScopeInfo(
      context.filePath,
    ),
    targetPackageScope: context.workspaceLookup.findNearestPackageScopeInfo(
      context.resolvedFilePath,
    ),
  });
}

function isAddRelativeProblemIfNeeded(options: {
  base: ImportRecordOptions;
  resolvedFilePath: string | null;
}): boolean {
  if (
    options.base.importRecord.kind !== 'triple-slash-path' &&
    !isRelativeSpecifier(options.base.importRecord.specifier)
  ) {
    return false;
  }

  addRelativeImportProblems({
    config: options.base.config,
    filePath: options.base.filePath,
    importRecord: options.base.importRecord,
    owner: options.base.owner,
    findings: options.base.findings,
    resolvedFilePath: options.resolvedFilePath,
    workspaceLookup: options.base.workspaceLookup,
  });
  return true;
}

function isAddPackageImportIfNeeded(options: {
  base: ImportRecordOptions;
  resolvedFilePath: string | null;
}): boolean {
  if (!isPackageImportSpecifier(options.base.importRecord.specifier)) {
    return false;
  }

  addPackageImportProblem({
    config: options.base.config,
    importRecord: options.base.importRecord,
    owner: options.base.owner,
    packages: options.base.packages,
    findings: options.base.findings,
    resolvedFilePath: options.resolvedFilePath,
    importAuthorityAllowRules: options.base.importAuthorityAllowRules,
    rootPackage: options.base.rootPackage,
    workspaceLookup: options.base.workspaceLookup,
  });
  return true;
}

function addBareImportIfNeeded(options: {
  base: ImportRecordOptions;
  resolvedFilePath: string | null;
}): void {
  if (shouldSkipBarePackageAuthorization(options.base.importRecord)) {
    return;
  }

  addBarePackageImportProblems({
    config: options.base.config,
    fallbackPackageName: getPackageRootSpecifier(
      options.base.importRecord.specifier,
    ),
    importAuthorityAllowRules: options.base.importAuthorityAllowRules,
    importRecord: options.base.importRecord,
    owner: options.base.owner,
    packages: options.base.packages,
    findings: options.base.findings,
    resolvedFilePath: options.resolvedFilePath,
    rootPackage: options.base.rootPackage,
    runtimeModuleRules: options.base.runtimeModuleRules,
    workspaceLookup: options.base.workspaceLookup,
  });
}

function addImportKindProblem(options: {
  base: ImportRecordOptions;
  resolvedFilePath: string | null;
}): void {
  if (
    isAddRelativeProblemIfNeeded(options) ||
    isAddPackageImportIfNeeded(options)
  ) {
    return;
  }

  addBareImportIfNeeded(options);
}

export function addImportRecordProblems(options: ImportRecordOptions): void {
  const context = {
    base: options,
    resolvedFilePath: options.resolvedFilePath,
  };

  if (!isAddBoundaryProblemIfNeeded(context)) {
    addImportKindProblem(context);
  }
}
