import type { ImportRecord } from '#core/import-graph/context';
import { getPackageRootSpecifier } from '#core/workspace/actions';
import {
  isPackageImportSpecifier,
  isProtocolModuleSpecifier,
} from '#utils/module-specifier';
import { normalizeAbsolutePath } from '#utils/path';
import { isTypeOnlyImportRecord } from '../core/import-analysis/records';
import {
  findPackageImportMatch,
  getDefinitelyTypedPackageName,
  isDependencyAuthorized,
} from '../core/packages/authority';
import { getResolvedPackageName } from '../governance/import-resolution';
import { isNodeBuiltinSpecifier } from './dependency-rules';
import { findMatchingWorkspaceRootDependencyGrant } from './import-authority-grants';
import { collectIntermediateWorkspacePackages } from './import-authorization-resolution';
import { packageImportTargets } from './package-import-validator';
import type { NormalizedSourceRules } from './rule-types';
import type { SourceImportOptions } from './source-import-validation';
import type { PackageImportValidationOptions } from './source-types';

export function importIdentity(record: ImportRecord): string {
  return JSON.stringify([
    record.domain,
    record.kind,
    record.specifier,
    record.locator.occurrence,
    record.compilerRequest?.mode,
    record.compilerRequest?.role,
    record.compilerRequest?.contextConfig,
    record.configurationSource,
  ]);
}

export function projectDenySelection(
  rules: NormalizedSourceRules,
  configPath: string,
): [string, string[]] | null {
  const normalized = normalizeAbsolutePath(configPath);
  const source = rules.dtsToSource.get(normalized) ?? normalized;
  const applicable = rules.rules.filter((rule) => rule.fromSources.has(source));
  return applicable.length === 0
    ? null
    : [source, applicable.flatMap((rule) => rule.deny.map((deny) => deny.dep))];
}

export function denyInputs(
  base: SourceImportOptions,
  configPath: string,
  resolved: string | null,
): unknown {
  const selection = projectDenySelection(base.sourceRules, configPath);
  if (!selection) return null;
  return [
    selection,
    resolved && getResolvedPackageName(resolved, base.workspaceLookup),
  ];
}

function dependencyInputs(
  options: PackageImportValidationOptions,
  name: string,
) {
  const { owner, rootPackage } = options;
  if (isDependencyAuthorized(owner.manifest, name)) return [name, 'local'];
  if (!rootPackage || !findMatchingWorkspaceRootDependencyGrant(options, name))
    return [name, 'ungranted'];
  const between = collectIntermediateWorkspacePackages(options);
  return [
    name,
    rootPackage.directory,
    isDependencyAuthorized(rootPackage.manifest, name),
    between.map((package_) => [
      package_.directory,
      isDependencyAuthorized(package_.manifest, name),
    ]),
  ];
}

export function authorityInputs(
  options: PackageImportValidationOptions &
    Pick<SourceImportOptions, 'runtimeModuleRules'>,
): unknown {
  const {
    owner,
    workspaceLookup,
    importRecord,
    resolvedFilePath,
    runtimeModuleRules,
  } = options;
  const { specifier } = importRecord;
  const target = resolvedFilePath
    ? workspaceLookup.classifyResolvedPackageTarget({ owner, resolvedFilePath })
    : undefined;
  const info =
    target && target.kind !== 'unowned' ? target.packageInfo : undefined;
  const evidence = [
    owner.packageJsonPath,
    owner.name,
    resolvedFilePath,
    target?.kind,
    info?.name,
    info?.packageJsonPath,
    target?.kind === 'other-owner'
      ? [target.targetOwner.name, target.targetOwner.packageJsonPath]
      : undefined,
  ];
  if (isPackageImportSpecifier(specifier)) {
    const scope = workspaceLookup.findNearestPackageScopeInfo(
      importRecord.filePath,
    );
    const match = findPackageImportMatch(scope?.manifest.imports, specifier);
    const scopes =
      scope && match
        ? packageImportTargets(scope, match, specifier).files.map((file) => [
            file,
            (
              workspaceLookup.findGovernedPackageScopeInfo(file) ??
              workspaceLookup.findNearestPackageScopeInfo(file)
            )?.packageJsonPath,
          ])
        : undefined;
    return [
      evidence,
      scope?.packageJsonPath,
      match,
      scopes,
      info?.name && dependencyInputs(options, info.name),
      resolvedFilePath &&
        workspaceLookup.findNearestPackageScopeInfo(resolvedFilePath)
          ?.packageJsonPath,
    ];
  }
  const name = getPackageRootSpecifier(specifier);
  const types =
    isTypeOnlyImportRecord(importRecord) && getDefinitelyTypedPackageName(name);
  return [
    evidence,
    workspaceLookup.findPackageForSpecifier(specifier)?.directory,
    runtimeModuleRules.usesDefaultRules &&
      (isNodeBuiltinSpecifier(specifier) ||
        (resolvedFilePath === null && isProtocolModuleSpecifier(specifier))),
    runtimeModuleRules.matchesConfigured(specifier),
    dependencyInputs(options, name),
    types &&
      (!resolvedFilePath || info?.name === types) &&
      dependencyInputs(options, types),
  ];
}
