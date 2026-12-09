import type { ResolvedLiminaConfig } from '#config/runner';
import rawPicomatch from 'picomatch';
import { DEFAULT_RUNTIME_MODULES_TOKEN } from '../config/schema/source-runtime-modules';
import type { CompiledRuntimeModuleRules } from './source-types';

const picomatch = rawPicomatch as unknown as (
  pattern: string,
  options?: { bash?: boolean; dot?: boolean; posixSlashes?: boolean },
) => (value: string) => boolean;

function createSpecifierMatcher(pattern: string): (value: string) => boolean {
  return /[*?[\]{}()!+]/u.test(pattern)
    ? picomatch(pattern, { bash: true, dot: true, posixSlashes: true })
    : (value) => value === pattern;
}

export function compileRuntimeModuleRules(
  config: ResolvedLiminaConfig,
): CompiledRuntimeModuleRules {
  const configured = config.source?.runtimeModules;
  if (configured === undefined) {
    return {
      matchesConfigured: () => false,
      usesDefaultRules: true,
    };
  }

  let hasDefaultRules = false;
  const uniquePatterns = new Set<string>();
  for (const entry of configured) {
    const trimmed = entry.trim();
    if (trimmed === DEFAULT_RUNTIME_MODULES_TOKEN) {
      hasDefaultRules = true;
      continue;
    }
    if (trimmed.length > 0) uniquePatterns.add(trimmed);
  }

  const matchers = [...uniquePatterns].map(createSpecifierMatcher);
  return {
    matchesConfigured: (specifier) =>
      matchers.some((matches) => matches(specifier)),
    usesDefaultRules: hasDefaultRules,
  };
}
