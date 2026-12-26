import { getPackageRootSpecifier } from '#core/workspace/actions';
import {
  isBarePackageSpecifier,
  isRelativeSpecifier,
} from '#utils/module-specifier';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findPackageImportMatch } from '../core/packages/authority';
import { expandPackageImportTargets } from '../core/packages/import-targets';
import type {
  NearestPackageInfo,
  ResolvedPackageTarget,
} from '../core/packages/owners';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { addPackageImportAuthorizationProblem } from './import-authorization-finding';
import { resolvePackageImportAuthorization } from './import-authorization-resolution';
import {
  addPackageImportOutsideSourceOwnership,
  addUnauthorizedPackageImportSpecifier,
  addUnresolvedPackageImportSpecifier,
} from './package-import-specifier-findings';
import {
  addPackageImportOtherOwnerProblem,
  addPackageImportRelativeScopeProblem,
  addResolvedPackageWithoutNameProblem,
} from './package-import-target-findings';
import type {
  PackageImportValidationOptions,
  ValidatedPackageImport,
} from './source-types';

function isResolvedInsidePackageScope(options: {
  packageScope: NearestPackageInfo;
  resolvedFilePath: string;
  workspaceLookup: WorkspaceLookupIndex;
}): boolean {
  const target =
    options.workspaceLookup.findGovernedPackageScopeInfo(
      options.resolvedFilePath,
    ) ??
    options.workspaceLookup.findNearestPackageScopeInfo(
      options.resolvedFilePath,
    );
  return target?.packageJsonPath === options.packageScope.packageJsonPath;
}

export function packageImportTargets(
  scope: NearestPackageInfo,
  match: ValidatedPackageImport['match'],
  specifier: string,
): { files: string[]; names: Set<string> } {
  const targets = expandPackageImportTargets(match.value, match.key, specifier);
  const names = new Set<string>();
  const files: string[] = [];
  for (const target of targets) {
    if (typeof target !== 'string') continue;
    if (isBarePackageSpecifier(target))
      names.add(getPackageRootSpecifier(target));
    if (!isRelativeSpecifier(target)) continue;
    let file: string;
    try {
      file = fileURLToPath(
        new URL(target, pathToFileURL(scope.packageJsonPath)),
      );
    } catch {
      // The compiler cannot resolve an invalid file URL as a manifest-relative input.
      continue;
    }
    files.push(file);
  }
  return { files, names };
}

function escapedRelativeTarget(
  context: ValidatedPackageImport,
): string | undefined {
  const scope = context.packageScope;
  const isInside = (file: string) =>
    isResolvedInsidePackageScope({
      packageScope: scope,
      resolvedFilePath: file,
      workspaceLookup: context.workspaceLookup,
    });
  const { files, names } = packageImportTargets(
    scope,
    context.match,
    context.importRecord.specifier,
  );
  for (const file of files) {
    if (!isInside(file)) return file;
  }
  if (isInside(context.resolvedFilePath)) return undefined;
  if (context.match.targetKind === 'relative') return context.resolvedFilePath;
  if (context.match.targetKind === 'mixed') {
    const actual = context.workspaceLookup.findNearestPackageScopeInfo(
      context.resolvedFilePath,
    )?.name;
    if (!actual || !names.has(actual)) return context.resolvedFilePath;
  }
  return undefined;
}

function addRelativeScopeFinding(
  context: ValidatedPackageImport,
  resolvedFilePath: string,
): void {
  addPackageImportRelativeScopeProblem({
    ...context,
    resolvedFilePath,
    targetPackageScope:
      context.workspaceLookup.findNearestPackageScopeInfo(resolvedFilePath),
  });
}

function checkPackageTarget(
  context: ValidatedPackageImport,
  target: Extract<
    ResolvedPackageTarget,
    { kind: 'other-owner' | 'artifact-package' }
  >,
): void {
  const { packageInfo } = target;
  const packageName = packageInfo.name;
  if (!packageName) {
    addResolvedPackageWithoutNameProblem({ ...context, packageInfo });
    return;
  }
  const authorization = resolvePackageImportAuthorization(context, packageName);
  if (!authorization.authorized) {
    addPackageImportAuthorizationProblem({
      ...context,
      authorization,
      packageName,
      workspacePackage:
        target.kind === 'other-owner' ? target.workspacePackage : null,
    });
  }
}

export function addPackageImportProblem(
  options: PackageImportValidationOptions,
): void {
  const { importRecord, owner, resolvedFilePath, workspaceLookup } = options;
  const packageScope = workspaceLookup.findNearestPackageScopeInfo(
    importRecord.filePath,
  );
  const match = findPackageImportMatch(
    packageScope?.manifest.imports,
    importRecord.specifier,
  );
  if (!match || !packageScope) {
    addUnauthorizedPackageImportSpecifier({ ...options, packageScope });
    return;
  }
  if (!resolvedFilePath) {
    addUnresolvedPackageImportSpecifier({ ...options, packageScope });
    return;
  }

  const context = { ...options, match, packageScope, resolvedFilePath };
  const escaped = escapedRelativeTarget(context);
  if (escaped !== undefined) {
    addRelativeScopeFinding(context, escaped);
    return;
  }

  const target = workspaceLookup.classifyResolvedPackageTarget({
    owner,
    resolvedFilePath,
  });
  const isPackage =
    match.targetKind === 'package' || match.targetKind === 'mixed';
  switch (target.kind) {
    case 'current-owner': {
      if (!isPackage && !isResolvedInsidePackageScope(context)) {
        addRelativeScopeFinding(context, resolvedFilePath);
      }
      return;
    }
    case 'other-owner': {
      if (!isPackage) {
        addPackageImportOtherOwnerProblem({
          ...context,
          targetOwner: target.targetOwner,
          workspacePackage: target.workspacePackage,
        });
        return;
      }
      checkPackageTarget(context, target);
      return;
    }
    case 'artifact-package': {
      checkPackageTarget(context, target);
      return;
    }
    case 'unowned': {
      addPackageImportOutsideSourceOwnership(context);
    }
  }
}
