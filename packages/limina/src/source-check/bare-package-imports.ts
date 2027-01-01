import type { ImportRecord } from '#core/import-graph/context';
import {
  getPackageRootSpecifier,
  type WorkspacePackage,
} from '#core/workspace/actions';
import {
  isBarePackageSpecifier,
  isProtocolModuleSpecifier,
} from '#utils/module-specifier';
import { isTypeOnlyImportRecord } from '../core/import-analysis/records';
import { isKnownFrameworkVirtualSpecifier } from '../core/import-analysis/virtual-modules';
import { isDeclarationFile } from '../core/import-graph/declaration-classifier';
import { getDefinitelyTypedPackageName } from '../core/packages/authority';
import { isNodeBuiltinSpecifier } from './dependency-rules';
import { addPackageImportAuthorizationProblem } from './import-authorization-finding';
import { resolvePackageImportAuthorization } from './import-authorization-resolution';
import { addResolvedPackageWithoutNameProblem } from './package-import-target-findings';
import type {
  CompiledRuntimeModuleRules,
  PackageImportValidationOptions,
} from './source-types';

interface BareImportOptions extends PackageImportValidationOptions {
  runtimeModuleRules: CompiledRuntimeModuleRules;
}

function isCommentDependency(importRecord: ImportRecord): boolean {
  return [
    'jsdoc-import',
    'triple-slash-path',
    'triple-slash-types',
    'jsx-import-source',
    'environment-pragma',
  ].includes(importRecord.kind);
}

function isAuthorizedViaDefinitelyTyped(
  options: BareImportOptions,
  packageName: string,
  resolvedPackageName: string | undefined,
): boolean {
  if (!isTypeOnlyImportRecord(options.importRecord)) return false;

  const types = getDefinitelyTypedPackageName(packageName);
  return (
    types !== null &&
    (resolvedPackageName === types || options.resolvedFilePath === null) &&
    resolvePackageImportAuthorization(options, types).authorized
  );
}

function checkAuthorization(
  options: BareImportOptions,
  packageName: string,
  workspacePackage?: WorkspacePackage | null,
  resolvedPackageName?: string,
): void {
  const authorization = resolvePackageImportAuthorization(options, packageName);
  if (
    authorization.authorized ||
    isAuthorizedViaDefinitelyTyped(options, packageName, resolvedPackageName)
  )
    return;

  addPackageImportAuthorizationProblem({
    ...options,
    authorization,
    dependencySpecifier:
      resolvedPackageName === packageName ? undefined : resolvedPackageName,
    packageName,
    workspacePackage:
      workspacePackage === undefined
        ? (options.packages.find(
            (candidate) => candidate.name === packageName,
          ) ?? null)
        : workspacePackage,
  });
}

export function addBarePackageImportProblems(options: BareImportOptions): void {
  const {
    importRecord,
    owner,
    resolvedFilePath,
    runtimeModuleRules,
    workspaceLookup,
  } = options;
  const { specifier } = importRecord;
  if (
    !isBarePackageSpecifier(specifier) ||
    isKnownFrameworkVirtualSpecifier(specifier) ||
    isCommentDependency(importRecord) ||
    (runtimeModuleRules.usesDefaultRules &&
      isNodeBuiltinSpecifier(specifier) &&
      !workspaceLookup.findPackageForSpecifier(specifier) &&
      (!resolvedFilePath ||
        !workspaceLookup.findPackageForFile(resolvedFilePath)))
  )
    return;
  const packageName = getPackageRootSpecifier(specifier);
  if (owner.name === packageName) return;

  if (resolvedFilePath) {
    const target = workspaceLookup.classifyResolvedPackageTarget({
      owner,
      resolvedFilePath,
    });
    if (target.kind === 'current-owner') return;
    if (
      target.kind !== 'other-owner' &&
      !workspaceLookup.findPackageForSpecifier(specifier) &&
      runtimeModuleRules.matchesConfigured(specifier) &&
      isDeclarationFile(resolvedFilePath) &&
      (target.kind === 'unowned' ||
        (target.packageInfo.name !== undefined &&
          target.packageInfo.name !== packageName))
    )
      return;

    if (target.kind !== 'unowned') {
      const resolvedName =
        target.packageInfo.name ??
        (target.kind === 'other-owner' ? target.targetOwner.name : undefined);
      if (!resolvedName) {
        addResolvedPackageWithoutNameProblem({
          ...options,
          packageInfo: target.packageInfo,
        });
        return;
      }
      checkAuthorization(
        options,
        packageName,
        target.kind === 'other-owner' ? target.workspacePackage : null,
        resolvedName,
      );
      return;
    }
  } else if (
    resolvedFilePath === null &&
    !workspaceLookup.findPackageForSpecifier(specifier) &&
    (runtimeModuleRules.matchesConfigured(specifier) ||
      (runtimeModuleRules.usesDefaultRules &&
        isProtocolModuleSpecifier(specifier)))
  )
    return;

  checkAuthorization(options, packageName);
}
