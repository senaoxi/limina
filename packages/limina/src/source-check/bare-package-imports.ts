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
import { isNodeBuiltinSpecifier } from '../graph-check/rules';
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

function getDefinitelyTypedPackageName(packageName: string): string | null {
  if (packageName.startsWith('@types/')) {
    return null;
  }

  if (!packageName.startsWith('@')) {
    return `@types/${packageName}`;
  }

  const slashIndex = packageName.indexOf('/');
  if (slashIndex <= 1 || slashIndex === packageName.length - 1) {
    return null;
  }

  const scope = packageName.slice(1, slashIndex);
  const name = packageName.slice(slashIndex + 1);
  return `@types/${scope}__${name}`;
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
  workspacePackage: WorkspacePackage | null,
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
    workspacePackage,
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
    (runtimeModuleRules.usesDefaultRules && isNodeBuiltinSpecifier(specifier))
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
    (runtimeModuleRules.matchesConfigured(specifier) ||
      (runtimeModuleRules.usesDefaultRules &&
        isProtocolModuleSpecifier(specifier)))
  )
    return;

  checkAuthorization(
    options,
    packageName,
    options.packages.find((candidate) => candidate.name === packageName) ??
      null,
  );
}
