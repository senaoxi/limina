import type { ResolvedLiminaConfig } from '#config/runner';
import type { ImportRecord } from '#core/import-graph/context';
import {
  getPackageRootSpecifier,
  type PackageOwner,
  type WorkspacePackage,
} from '#core/workspace/actions';
import {
  isBarePackageSpecifier,
  isProtocolModuleSpecifier,
  isUrlOrDataOrFileSpecifier,
  isVirtualModuleSpecifier,
} from '#utils/module-specifier';
import { isTypeOnlyImportRecord } from '../core/import-analysis/records';
import { isKnownFrameworkVirtualSpecifier } from '../core/import-analysis/virtual-modules';
import { isDeclarationFile } from '../core/import-graph/declaration-classifier';
import type { ResolvedPackageTarget } from '../core/packages/owners';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { isNodeBuiltinSpecifier } from '../graph-check/rules';
import type { SourceFinding } from './findings';
import { addPackageImportAuthorizationProblem } from './import-authorization-finding';
import { resolvePackageImportAuthorization } from './import-authorization-resolution';
import { addResolvedPackageWithoutNameProblem } from './package-import-target-findings';
import type {
  CompiledImportAuthorityAllowRule,
  CompiledRuntimeModuleRules,
} from './source-types';

interface BareImportOptions {
  config: ResolvedLiminaConfig;
  importAuthorityAllowRules: CompiledImportAuthorityAllowRule[];
  importRecord: ImportRecord;
  owner: PackageOwner;
  packages: WorkspacePackage[];
  findings: SourceFinding[];
  rootPackage: WorkspacePackage | null;
  runtimeModuleRules: CompiledRuntimeModuleRules;
}

interface PackageAuthorityTarget {
  requestedPackageName: string;
  resolvedPackageName?: string;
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

export function shouldSkipBarePackageAuthorization(
  importRecord: ImportRecord,
): boolean {
  const predicates = [
    isUrlOrDataOrFileSpecifier(importRecord.specifier),
    isVirtualModuleSpecifier(importRecord.specifier),
    isKnownFrameworkVirtualSpecifier(importRecord.specifier),
    !isBarePackageSpecifier(importRecord.specifier),
    isCommentDependency(importRecord),
  ];

  return predicates.includes(true);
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

function getBarePackageImportAuthorityTarget(options: {
  importRecord: ImportRecord;
  resolvedPackageName?: string;
}): PackageAuthorityTarget {
  const requestedPackageName = getPackageRootSpecifier(
    options.importRecord.specifier,
  );

  return options.resolvedPackageName
    ? { requestedPackageName, resolvedPackageName: options.resolvedPackageName }
    : { requestedPackageName };
}

function getResolvedPackageNameDiagnostic(
  authorityTarget: PackageAuthorityTarget,
): string | undefined {
  const resolvedName = authorityTarget.resolvedPackageName;
  if (!resolvedName) {
    return undefined;
  }

  return resolvedName === authorityTarget.requestedPackageName
    ? undefined
    : resolvedName;
}

function isAuthorizedViaDefinitelyTyped(options: {
  authorityTarget: PackageAuthorityTarget;
  base: BareImportOptions;
  resolvedFilePath: string | null;
}): boolean {
  if (!isTypeOnlyImportRecord(options.base.importRecord)) {
    return false;
  }

  const definitelyTypedPackageName = getDefinitelyTypedPackageName(
    options.authorityTarget.requestedPackageName,
  );
  if (definitelyTypedPackageName === null) {
    return false;
  }

  // Only accept @types/* when TS actually resolved declarations from that
  // @types/* package (or failed to resolve any physical file). If TS resolved
  // bundled .d.ts from an undeclared runtime package, keep reporting it.
  const canUseDefinitelyTyped =
    options.authorityTarget.resolvedPackageName ===
      definitelyTypedPackageName || options.resolvedFilePath === null;
  if (!canUseDefinitelyTyped) {
    return false;
  }

  return resolvePackageImportAuthorization({
    config: options.base.config,
    importAuthorityAllowRules: options.base.importAuthorityAllowRules,
    importRecord: options.base.importRecord,
    owner: options.base.owner,
    packageName: definitelyTypedPackageName,
    packages: options.base.packages,
    rootPackage: options.base.rootPackage,
  }).authorized;
}

function addUnauthorizedBarePackage(options: {
  base: BareImportOptions;
  resolvedFilePath: string | null;
  resolvedPackageName?: string;
  workspacePackage: WorkspacePackage | null;
}): void {
  const authorityTarget = getBarePackageImportAuthorityTarget({
    importRecord: options.base.importRecord,
    resolvedPackageName: options.resolvedPackageName,
  });
  const authorization = resolvePackageImportAuthorization({
    config: options.base.config,
    importAuthorityAllowRules: options.base.importAuthorityAllowRules,
    importRecord: options.base.importRecord,
    owner: options.base.owner,
    packageName: authorityTarget.requestedPackageName,
    packages: options.base.packages,
    rootPackage: options.base.rootPackage,
  });
  if (
    authorization.authorized ||
    isAuthorizedViaDefinitelyTyped({
      authorityTarget,
      base: options.base,
      resolvedFilePath: options.resolvedFilePath,
    })
  ) {
    return;
  }

  addPackageImportAuthorizationProblem({
    authorization,
    config: options.base.config,
    dependencySpecifier: getResolvedPackageNameDiagnostic(authorityTarget),
    importRecord: options.base.importRecord,
    owner: options.base.owner,
    packageName: authorityTarget.requestedPackageName,
    findings: options.base.findings,
    workspacePackage: options.workspacePackage,
  });
}

function handleOtherOwnerTarget(options: {
  base: BareImportOptions;
  resolvedFilePath: string;
  target: Extract<ResolvedPackageTarget, { kind: 'other-owner' }>;
}): void {
  const resolvedPackageName =
    options.target.packageInfo.name ?? options.target.targetOwner.name;
  if (!resolvedPackageName) {
    addResolvedPackageWithoutNameProblem({
      config: options.base.config,
      findings: options.base.findings,
      importRecord: options.base.importRecord,
      owner: options.base.owner,
      packageInfo: options.target.packageInfo,
    });
    return;
  }

  addUnauthorizedBarePackage({
    base: options.base,
    resolvedFilePath: options.resolvedFilePath,
    resolvedPackageName,
    workspacePackage: options.target.workspacePackage,
  });
}

function handleArtifactTarget(options: {
  base: BareImportOptions;
  resolvedFilePath: string;
  target: Extract<ResolvedPackageTarget, { kind: 'artifact-package' }>;
}): void {
  const resolvedPackageName = options.target.packageInfo.name;
  if (!resolvedPackageName) {
    addResolvedPackageWithoutNameProblem({
      config: options.base.config,
      findings: options.base.findings,
      importRecord: options.base.importRecord,
      owner: options.base.owner,
      packageInfo: options.target.packageInfo,
    });
    return;
  }

  addUnauthorizedBarePackage({
    base: options.base,
    resolvedFilePath: options.resolvedFilePath,
    resolvedPackageName,
    workspacePackage: null,
  });
}

function isProcessOwnedTarget(options: {
  base: BareImportOptions;
  resolvedFilePath: string;
  target: ResolvedPackageTarget;
}): boolean {
  if (options.target.kind === 'current-owner') {
    return true;
  }

  if (options.target.kind !== 'other-owner') {
    return false;
  }

  handleOtherOwnerTarget({
    base: options.base,
    resolvedFilePath: options.resolvedFilePath,
    target: options.target,
  });
  return true;
}

function isConfiguredRuntimeDeclarationArtifact(options: {
  base: BareImportOptions;
  fallbackPackageName: string;
  resolvedFilePath: string;
  target: Extract<ResolvedPackageTarget, { kind: 'artifact-package' }>;
}): boolean {
  const resolvedPackageName = options.target.packageInfo.name;
  return (
    options.base.runtimeModuleRules.matchesConfigured(
      options.base.importRecord.specifier,
    ) &&
    isDeclarationFile(options.resolvedFilePath) &&
    resolvedPackageName !== undefined &&
    resolvedPackageName !== options.fallbackPackageName
  );
}

function isProcessArtifactTarget(options: {
  base: BareImportOptions;
  fallbackPackageName: string;
  resolvedFilePath: string;
  target: ResolvedPackageTarget;
}): boolean {
  if (options.target.kind !== 'artifact-package') {
    return false;
  }

  if (
    isConfiguredRuntimeDeclarationArtifact({
      base: options.base,
      fallbackPackageName: options.fallbackPackageName,
      resolvedFilePath: options.resolvedFilePath,
      target: options.target,
    })
  ) {
    return true;
  }

  handleArtifactTarget({
    base: options.base,
    resolvedFilePath: options.resolvedFilePath,
    target: options.target,
  });
  return true;
}

function isProcessUnownedRuntimeDeclaration(options: {
  base: BareImportOptions;
  resolvedFilePath: string;
  target: ResolvedPackageTarget;
}): boolean {
  return (
    options.target.kind === 'unowned' &&
    options.base.runtimeModuleRules.matchesConfigured(
      options.base.importRecord.specifier,
    ) &&
    isDeclarationFile(options.resolvedFilePath)
  );
}

function isProcessResolvedTarget(options: {
  base: BareImportOptions;
  fallbackPackageName: string;
  resolvedFilePath: string;
  target: ResolvedPackageTarget;
}): boolean {
  return (
    isProcessOwnedTarget(options) ||
    isProcessArtifactTarget(options) ||
    isProcessUnownedRuntimeDeclaration(options)
  );
}

function isProcessResolvedBareImport(options: {
  base: BareImportOptions;
  fallbackPackageName: string;
  resolvedFilePath: string | null;
  workspaceLookup: WorkspaceLookupIndex;
}): boolean {
  if (!options.resolvedFilePath) {
    return false;
  }

  const target = options.workspaceLookup.classifyResolvedPackageTarget({
    owner: options.base.owner,
    resolvedFilePath: options.resolvedFilePath,
  });
  return isProcessResolvedTarget({
    base: options.base,
    fallbackPackageName: options.fallbackPackageName,
    resolvedFilePath: options.resolvedFilePath,
    target,
  });
}

function findWorkspacePackage(
  packages: WorkspacePackage[],
  packageName: string,
): WorkspacePackage | null {
  const workspacePackage = packages.find(
    (candidate) => candidate.name === packageName,
  );

  return workspacePackage ?? null;
}

function shouldIgnoreSelfImport(options: {
  fallbackPackageName: string;
  owner: PackageOwner;
}): boolean {
  return options.owner.name === options.fallbackPackageName;
}

function isUnresolvedRuntimeModule(options: {
  resolvedFilePath: string | null;
  runtimeModuleRules: CompiledRuntimeModuleRules;
  specifier: string;
}): boolean {
  return (
    options.resolvedFilePath === null &&
    (options.runtimeModuleRules.matchesConfigured(options.specifier) ||
      (options.runtimeModuleRules.usesDefaultRules &&
        isProtocolModuleSpecifier(options.specifier)))
  );
}

function isDefaultNodeBuiltin(options: {
  runtimeModuleRules: CompiledRuntimeModuleRules;
  specifier: string;
}): boolean {
  return (
    options.runtimeModuleRules.usesDefaultRules &&
    isNodeBuiltinSpecifier(options.specifier)
  );
}

export function addBarePackageImportProblems(
  options: BareImportOptions & {
    fallbackPackageName: string;
    resolvedFilePath: string | null;
    workspaceLookup: WorkspaceLookupIndex;
  },
): void {
  if (
    isDefaultNodeBuiltin({
      runtimeModuleRules: options.runtimeModuleRules,
      specifier: options.importRecord.specifier,
    }) ||
    shouldIgnoreSelfImport(options) ||
    isProcessResolvedBareImport({
      base: options,
      fallbackPackageName: options.fallbackPackageName,
      resolvedFilePath: options.resolvedFilePath,
      workspaceLookup: options.workspaceLookup,
    }) ||
    isUnresolvedRuntimeModule({
      resolvedFilePath: options.resolvedFilePath,
      runtimeModuleRules: options.runtimeModuleRules,
      specifier: options.importRecord.specifier,
    })
  ) {
    return;
  }

  const workspacePackage = findWorkspacePackage(
    options.packages,
    options.fallbackPackageName,
  );
  addUnauthorizedBarePackage({
    base: options,
    resolvedFilePath: options.resolvedFilePath,
    workspacePackage,
  });
}
