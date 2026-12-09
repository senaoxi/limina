import {
  isPackageImportSpecifier,
  isRelativeSpecifier,
  isUrlOrDataOrFileSpecifier,
} from '#utils/module-specifier';
import {
  addConfigIssue,
  type ConfigValidationContext,
  isAbsolutePublicSelector,
  isNonEmptyString,
} from './shared';

export const DEFAULT_RUNTIME_MODULES_TOKEN = '...' as const;

const runtimeModulesPath = ['source', 'runtimeModules'] as const;

function isDisallowedSpecifierPattern(pattern: string): boolean {
  return (
    isRelativeSpecifier(pattern) ||
    isPackageImportSpecifier(pattern) ||
    isUrlOrDataOrFileSpecifier(pattern) ||
    isAbsolutePublicSelector(pattern)
  );
}

function isWildcardOnlyPattern(pattern: string): boolean {
  return pattern.replaceAll(/[*?/]/gu, '').length === 0;
}

function validatePatternEntry(options: {
  ctx: ConfigValidationContext;
  index: number;
  pattern: string;
}): void {
  const path = [...runtimeModulesPath, options.index];
  if (options.pattern.startsWith('!')) {
    addConfigIssue(
      options.ctx,
      path,
      'source.runtimeModules entries must use positive module specifier patterns.',
    );
    return;
  }
  if (isDisallowedSpecifierPattern(options.pattern)) {
    addConfigIssue(
      options.ctx,
      path,
      'source.runtimeModules entries must be bare or protocol module specifier patterns, not relative, absolute, #imports, or URL specifiers.',
    );
    return;
  }
  if (isWildcardOnlyPattern(options.pattern)) {
    addConfigIssue(
      options.ctx,
      path,
      'source.runtimeModules entries must not use wildcard-only patterns that match all packages.',
    );
  }
}

function isDefaultTokenEntry(options: {
  ctx: ConfigValidationContext;
  index: number;
  value: unknown;
}): boolean {
  if (!isNonEmptyString(options.value)) {
    addConfigIssue(
      options.ctx,
      [...runtimeModulesPath, options.index],
      'source.runtimeModules entries must be non-empty strings.',
    );
    return false;
  }
  const pattern = options.value.trim();
  if (pattern === DEFAULT_RUNTIME_MODULES_TOKEN) return true;
  validatePatternEntry({ ctx: options.ctx, index: options.index, pattern });
  return false;
}

export function validateSourceRuntimeModulesConfig(
  value: unknown,
  context: ConfigValidationContext,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    addConfigIssue(
      context,
      [...runtimeModulesPath],
      'source.runtimeModules must be a string array.',
    );
    return;
  }
  let defaultTokenCount = 0;
  for (const [index, entry] of value.entries()) {
    if (isDefaultTokenEntry({ ctx: context, index, value: entry })) {
      defaultTokenCount += 1;
    }
  }
  if (defaultTokenCount > 1) {
    addConfigIssue(
      context,
      [...runtimeModulesPath],
      'source.runtimeModules may contain "..." at most once.',
    );
  }
}
