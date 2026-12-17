import { getPackageRootSpecifier } from '#core/workspace/actions';
import {
  isPackageImportSpecifier,
  isRelativeSpecifier,
  isUrlOrDataOrFileSpecifier,
} from '#utils/module-specifier';
import { normalizeAbsolutePath } from '#utils/path';
import { isBuiltin } from 'node:module';
import path from 'pathe';
import type {
  NormalizedSourceRules,
  SourceRuleDependencyDeny,
} from './rule-types';

function isMatchesWildcardParts(options: {
  prefix: string;
  suffix: string;
  value: string;
}): boolean {
  return (
    options.value.startsWith(options.prefix) &&
    options.value.endsWith(options.suffix)
  );
}

function isMatchWildcardPattern(pattern: string, value: string): boolean {
  if (pattern === value) {
    return true;
  }
  const wildcardIndex = pattern.indexOf('*');
  if (wildcardIndex === -1) {
    return false;
  }
  return isMatchesWildcardParts({
    prefix: pattern.slice(0, wildcardIndex),
    suffix: pattern.slice(wildcardIndex + 1),
    value,
  });
}

function normalizeNodeBuiltinName(name: string): string {
  return name.startsWith('node:') ? name.slice(5) : name;
}

function getNodeBuiltinRuleName(
  name: string,
): Pick<
  SourceRuleDependencyDeny,
  'matchAllNodeBuiltins' | 'normalizedName'
> | null {
  if (name === 'node:*') {
    return { matchAllNodeBuiltins: true, normalizedName: '*' };
  }
  const normalizedName = normalizeNodeBuiltinName(name);
  return isBuiltin(name)
    ? { matchAllNodeBuiltins: false, normalizedName }
    : null;
}

function createNodeBuiltinDependency(
  name: string,
  reason: string,
  ruleId: string,
): SourceRuleDependencyDeny | null {
  const normalized = getNodeBuiltinRuleName(name);
  if (normalized === null) {
    return null;
  }
  return {
    dep: name,
    kind: 'node-builtin',
    matchAllNodeBuiltins: normalized.matchAllNodeBuiltins,
    normalizedName: normalized.normalizedName,
    reason,
    ruleId,
  };
}

function createPackageImportDependency(
  name: string,
  reason: string,
  ruleId: string,
): SourceRuleDependencyDeny | null {
  if (!isPackageImportSpecifier(name)) {
    return null;
  }
  return {
    dep: name,
    kind: 'package-import',
    matchAllNodeBuiltins: false,
    normalizedName: name,
    reason,
    ruleId,
  };
}

function isInvalidPackageRuleName(name: string): boolean {
  return [
    isRelativeSpecifier(name),
    isUrlOrDataOrFileSpecifier(name),
    path.isAbsolute(name),
    getPackageRootSpecifier(name) !== name,
  ].some(Boolean);
}

function createPackageDependency(
  name: string,
  reason: string,
  ruleId: string,
): SourceRuleDependencyDeny | null {
  if (isInvalidPackageRuleName(name)) {
    return null;
  }
  return {
    dep: name,
    kind: 'package',
    matchAllNodeBuiltins: false,
    normalizedName: name,
    reason,
    ruleId,
  };
}

export function createNormalizedDependency(
  name: string,
  reason: string,
  ruleId: string,
): SourceRuleDependencyDeny | null {
  return (
    createNodeBuiltinDependency(name, reason, ruleId) ??
    createPackageImportDependency(name, reason, ruleId) ??
    createPackageDependency(name, reason, ruleId)
  );
}

export function isNodeBuiltinSpecifier(specifier: string): boolean {
  return isBuiltin(specifier);
}

function findPackageRule(
  dependencies: readonly SourceRuleDependencyDeny[],
  packageName: string,
): SourceRuleDependencyDeny | null {
  return (
    dependencies.find(
      (rule) => rule.kind === 'package' && rule.normalizedName === packageName,
    ) ?? null
  );
}

function findPackageImportRule(
  dependencies: readonly SourceRuleDependencyDeny[],
  specifier: string,
): SourceRuleDependencyDeny | null {
  return (
    dependencies.find(
      (rule) =>
        rule.kind === 'package-import' &&
        isMatchWildcardPattern(rule.normalizedName, specifier),
    ) ?? null
  );
}

function isMatchesNodeRule(
  rule: SourceRuleDependencyDeny,
  normalizedSpecifier: string,
): boolean {
  return (
    rule.kind === 'node-builtin' &&
    (rule.matchAllNodeBuiltins || rule.normalizedName === normalizedSpecifier)
  );
}

function findNodeBuiltinRule(
  dependencies: readonly SourceRuleDependencyDeny[],
  specifier: string,
): SourceRuleDependencyDeny | null {
  if (!isNodeBuiltinSpecifier(specifier)) {
    return null;
  }
  const normalizedSpecifier = normalizeNodeBuiltinName(specifier);
  return (
    dependencies.find((rule) => isMatchesNodeRule(rule, normalizedSpecifier)) ??
    null
  );
}

function isNonPackageDependencySpecifier(specifier: string): boolean {
  return [
    isRelativeSpecifier(specifier),
    isPackageImportSpecifier(specifier),
    isUrlOrDataOrFileSpecifier(specifier),
    path.isAbsolute(specifier),
  ].some(Boolean);
}

function findRuleForSpecifier(
  dependencies: readonly SourceRuleDependencyDeny[],
  specifier: string,
): SourceRuleDependencyDeny | null {
  const direct =
    findPackageImportRule(dependencies, specifier) ??
    findNodeBuiltinRule(dependencies, specifier);
  if (direct !== null) {
    return direct;
  }
  return isNonPackageDependencySpecifier(specifier)
    ? null
    : findPackageRule(dependencies, getPackageRootSpecifier(specifier));
}

export function getDeniedDependencyRulesForImport(options: {
  fromConfigPath: string;
  resolvedPackageName: string | null;
  rules: NormalizedSourceRules;
  specifier: string;
}): SourceRuleDependencyDeny[] {
  if (options.rules.rules.length === 0) {
    return [];
  }
  const normalized = normalizeAbsolutePath(options.fromConfigPath);
  const fromSource = options.rules.dtsToSource.get(normalized) ?? normalized;
  const violations: SourceRuleDependencyDeny[] = [];
  for (const rule of options.rules.rules) {
    if (!rule.fromSources.has(fromSource)) continue;
    const matched =
      findRuleForSpecifier(rule.deny, options.specifier) ??
      (options.resolvedPackageName === null
        ? null
        : findPackageRule(rule.deny, options.resolvedPackageName));
    if (matched !== null) {
      violations.push(matched);
    }
  }
  return violations;
}
