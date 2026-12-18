import { createHash } from 'node:crypto';
import path from 'pathe';
import { escapePath } from 'tinyglobby';

import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { compareCodeUnits } from '#utils/collections';
import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  toPosixPath,
  toRelativePath,
} from '#utils/path';
import { createDiscoveryMatcher, hasDotSegment } from '../discovery-patterns';
import { collectActivatedPackageFileCandidates } from './file-candidates';
import type { ValidatedWorkspaceContext } from './validated-context';

export type ActiveFrameworkSourceFamily = 'astro' | 'svelte' | 'vue';

const DEFAULT_SOURCE_TOKEN = '...' as const;

const defaultTypeScriptSourceExtensions = [
  '.ts',
  '.tsx',
  '.d.ts',
  '.cts',
  '.d.cts',
  '.mts',
  '.d.mts',
] as const;

const defaultSourceInclude = defaultTypeScriptSourceExtensions.map(
  (extension) => `**/*${extension}`,
);

const frameworkDefaultExtensionByFamily: Record<
  ActiveFrameworkSourceFamily,
  string
> = {
  astro: '.astro',
  svelte: '.svelte',
  vue: '.vue',
};

const defaultSourceExclude = [
  'node_modules',
  'bower_components',
  'jspm_packages',
  '.vitepress/cache/**',
  '**/.vitepress/cache/**',
  '.vitepress/dist/**',
  '**/.vitepress/dist/**',
] as const;

function uniquePatterns(patterns: readonly string[]): string[] {
  const seen = new Set<string>();

  return patterns.filter((pattern) => {
    if (seen.has(pattern)) {
      return false;
    }

    seen.add(pattern);
    return true;
  });
}

function hasGlobSyntax(pattern: string): boolean {
  return /[*?[\]{}()!+@]/u.test(pattern);
}

function isDirectoryShorthand(pattern: string): boolean {
  return (
    !hasGlobSyntax(pattern) && !pattern.includes('/') && !path.extname(pattern)
  );
}

function expandPlainSourceExcludePattern(normalized: string): string[] {
  return [
    normalized,
    normalized.includes('/') ? `${normalized}/**` : `**/${normalized}`,
  ];
}

function normalizeNonEmptySourceExcludePattern(normalized: string): string[] {
  if (isDirectoryShorthand(normalized)) {
    return [`${normalized}/**`, `**/${normalized}/**`];
  }

  return hasGlobSyntax(normalized)
    ? [normalized]
    : expandPlainSourceExcludePattern(normalized);
}

function normalizeSourceExcludePattern(pattern: string): string[] {
  const normalized = pattern.replaceAll('\\', '/').replace(/\/+$/u, '');
  return normalized ? normalizeNonEmptySourceExcludePattern(normalized) : [];
}

function normalizeExactDirectoryExcludePattern(pattern: string): string[] {
  const normalized = pattern.replaceAll('\\', '/').replace(/\/+$/u, '');

  return normalized ? [normalized, `${normalized}/**`] : [];
}

function collectDefaultSourceExcludePatterns(options: {
  config: ResolvedLiminaConfig;
  outputRoots?: readonly string[];
}): string[] {
  const staticExcludes = defaultSourceExclude.flatMap(
    normalizeSourceExcludePattern,
  );
  const outputExcludes = (options.outputRoots ?? []).flatMap((outDirectory) => {
    return normalizeExactDirectoryExcludePattern(
      toPosixPath(toRelativePath(options.config.rootDir, outDirectory)),
    );
  });

  return uniquePatterns([...staticExcludes, ...outputExcludes]);
}

function expandSourceExcludePatterns(options: {
  configured: readonly string[] | undefined;
  defaults: readonly string[];
}): string[] {
  if (options.configured === undefined) {
    return [...options.defaults];
  }

  const expanded = options.configured.flatMap((pattern) =>
    pattern === DEFAULT_SOURCE_TOKEN
      ? options.defaults
      : normalizeSourceExcludePattern(pattern),
  );

  return uniquePatterns(expanded);
}

const activeFrameworkSourceFamilies = new Set<string>([
  'astro',
  'svelte',
  'vue',
]);

function isActiveFrameworkSourceFamily(
  family: string | undefined,
): family is ActiveFrameworkSourceFamily {
  return family !== undefined && activeFrameworkSourceFamilies.has(family);
}

function collectFrameworkFamiliesFromGraph(
  generatedGraph: GeneratedTsconfigGraphResult | undefined,
): ReadonlySet<ActiveFrameworkSourceFamily> {
  const families = new Set<ActiveFrameworkSourceFamily>();
  if (generatedGraph === undefined) return families;
  if (generatedGraph.ownershipPlan?.typeConfigs instanceof Map) {
    for (const state of generatedGraph.ownershipPlan.typeConfigs.values()) {
      if (state.semanticAuthorityUnavailable !== undefined) continue;
      const family =
        state.frozenSemanticAuthority?.family ??
        (state.semanticAuthority.kind === 'locked'
          ? state.semanticAuthority.family
          : undefined);
      if (isActiveFrameworkSourceFamily(family)) {
        families.add(family);
      }
    }
  }
  if (generatedGraph.governedSources instanceof Map) {
    for (const units of generatedGraph.governedSources.values()) {
      for (const unit of units.values()) {
        if (isActiveFrameworkSourceFamily(unit.semanticAuthority.family)) {
          families.add(unit.semanticAuthority.family);
        }
      }
    }
  }
  return families;
}

export function isUsingDefaultSourceInclude(
  config: ResolvedLiminaConfig,
): boolean {
  const configured = getConfiguredSourcePatterns(config).include;
  return configured === undefined || configured.includes(DEFAULT_SOURCE_TOKEN);
}

export function collectDefaultRequiredSourceExtensions(
  activeFrameworkFamilies?: ReadonlySet<ActiveFrameworkSourceFamily>,
): string[] {
  const frameworkExtensions = [...(activeFrameworkFamilies ?? [])]
    .sort(compareCodeUnits)
    .map((family) => frameworkDefaultExtensionByFamily[family]);
  return uniquePatterns([
    ...defaultTypeScriptSourceExtensions,
    ...frameworkExtensions,
  ]);
}

function collectDefaultSourceIncludePatterns(
  activeFrameworkFamilies?: ReadonlySet<ActiveFrameworkSourceFamily>,
): string[] {
  const frameworkPatterns = [...(activeFrameworkFamilies ?? [])]
    .sort(compareCodeUnits)
    .map((family) => `**/*${frameworkDefaultExtensionByFamily[family]}`);
  return uniquePatterns([...defaultSourceInclude, ...frameworkPatterns]);
}

function getConfiguredSourcePatterns(config: ResolvedLiminaConfig): {
  exclude?: readonly string[];
  include?: readonly string[];
} {
  return config.regions?.source ?? {};
}

function isPlainPathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('\\') &&
    !hasGlobSyntax(segment)
  );
}

function isPlainRelativeDirectoryPrefix(prefix: string): boolean {
  return prefix.split('/').every(isPlainPathSegment);
}

function collectSafePackageDirectoryIgnores(options: {
  configRootDir: string;
  excludePatterns: readonly string[];
  packageDirectory: string;
}): string[] {
  if (!isPathInsideDirectory(options.packageDirectory, options.configRootDir)) {
    return [];
  }

  const packagePrefix =
    options.packageDirectory === options.configRootDir
      ? ''
      : `${toPosixPath(
          toRelativePath(options.configRootDir, options.packageDirectory),
        )}/`;
  const ignores = new Set<string>();

  for (const pattern of options.excludePatterns) {
    if (pattern.includes('!') || !pattern.endsWith('/**')) {
      continue;
    }

    const body = pattern.slice(0, -3);
    if (body.startsWith('**/')) {
      const segment = body.slice(3);
      if (isPlainRelativeDirectoryPrefix(segment)) {
        const escaped = segment
          .split('/')
          .map((part) => escapePath(part))
          .join('/');
        ignores.add(`**/${escaped}/**`);
      }
      continue;
    }

    if (!isPlainRelativeDirectoryPrefix(body)) {
      continue;
    }

    if (packagePrefix.length === 0) {
      ignores.add(`${escapePath(body)}/**`);
    } else if (
      body.startsWith(packagePrefix) &&
      body.length > packagePrefix.length
    ) {
      ignores.add(`${escapePath(body.slice(packagePrefix.length))}/**`);
    }
  }

  return [...ignores];
}

function sourceExclusions(
  config: ResolvedLiminaConfig,
  workspaceContext: Pick<ValidatedWorkspaceContext, 'outputRoots'>,
): string[] {
  const configured = getConfiguredSourcePatterns(config);
  const exclude = expandSourceExcludePatterns({
    configured: configured.exclude,
    defaults: collectDefaultSourceExcludePatterns({
      config,
      outputRoots: workspaceContext.outputRoots,
    }),
  });
  const negativeIncludes = (configured.include ?? [])
    .filter((pattern) => pattern.startsWith('!'))
    .map((pattern) => pattern.slice(1))
    .filter((pattern) => pattern.length > 0);
  return [...exclude, ...negativeIncludes];
}

export function createSourceBoundaryExclusionMatcher(
  config: ResolvedLiminaConfig,
  workspaceContext: Pick<ValidatedWorkspaceContext, 'outputRoots'>,
): (filePath: string) => boolean {
  const matches = createDiscoveryMatcher(
    sourceExclusions(config, workspaceContext),
    'exclude',
  );
  return (filePath) =>
    matches(toPosixPath(toRelativePath(config.rootDir, filePath)));
}

function createSourceSelection(
  config: ResolvedLiminaConfig,
  workspaceContext: ValidatedWorkspaceContext,
  families: ReadonlySet<ActiveFrameworkSourceFamily>,
) {
  const configRootDirectory = normalizeAbsolutePath(config.rootDir);
  const includes = (getConfiguredSourcePatterns(config).include ?? []).filter(
    (pattern) => pattern !== DEFAULT_SOURCE_TOKEN && !pattern.startsWith('!'),
  );
  const defaults = isUsingDefaultSourceInclude(config)
    ? collectDefaultSourceIncludePatterns(families)
    : [];
  const excludePatterns = sourceExclusions(config, workspaceContext);
  const isExcluded = createDiscoveryMatcher(excludePatterns, 'exclude');
  const isIncluded = createDiscoveryMatcher(includes, 'include');
  const matchesDefault = createDiscoveryMatcher(defaults, 'include');
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        configRootDirectory,
        includes,
        defaults,
        excludePatterns,
      ]),
    )
    .digest('hex');
  return {
    dot: includes.length > 0,
    ignoreForPackage: (packageDirectory: string) =>
      collectSafePackageDirectoryIgnores({
        configRootDir: configRootDirectory,
        excludePatterns,
        packageDirectory,
      }),
    key,
    matches(filePath: string, packageDirectory: string) {
      const relative = toPosixPath(
        toRelativePath(configRootDirectory, filePath),
      );
      if (isExcluded(relative)) return false;
      if (isIncluded(relative)) return true;
      const local = toPosixPath(toRelativePath(packageDirectory, filePath));
      return !hasDotSegment(local) && matchesDefault(local);
    },
  };
}

export async function collectExpectedSourceFiles(
  config: ResolvedLiminaConfig,
  generatedGraph: GeneratedTsconfigGraphResult | undefined,
  workspaceContext: ValidatedWorkspaceContext,
  options?: {
    activeFrameworkFamilies?: ReadonlySet<ActiveFrameworkSourceFamily>;
  },
): Promise<Set<string>> {
  const activeFrameworkFamilies =
    options?.activeFrameworkFamilies ??
    collectFrameworkFamiliesFromGraph(generatedGraph);
  const candidates = await collectActivatedPackageFileCandidates(
    workspaceContext,
    undefined,
    createSourceSelection(config, workspaceContext, activeFrameworkFamilies),
  );

  return new Set(
    candidates.sort(
      (left, right) => Number(left > right) - Number(left < right),
    ),
  );
}
