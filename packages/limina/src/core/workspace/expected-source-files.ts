import { createHash } from 'node:crypto';
import path from 'pathe';
import rawPicomatch from 'picomatch';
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
import {
  collectActivatedPackageFileCandidates,
  createCandidateGlobMatcher,
} from './file-candidates';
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
  '.astro',
  '.svelte-kit',
  '.vitepress/cache/**',
  '**/.vitepress/cache/**',
  '.vitepress/dist/**',
  '**/.vitepress/dist/**',
] as const;

interface ExpandedSourcePatterns {
  patterns: string[];
  usesDefaultBundle: boolean;
}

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

function expandDefaultToken(options: {
  configured: readonly string[] | undefined;
  defaults: readonly string[];
}): ExpandedSourcePatterns {
  if (options.configured === undefined) {
    return {
      patterns: [...options.defaults],
      usesDefaultBundle: true,
    };
  }

  const isUsesDefaultBundle = options.configured.includes(DEFAULT_SOURCE_TOKEN);
  const expanded = options.configured.flatMap((pattern) =>
    pattern === DEFAULT_SOURCE_TOKEN ? options.defaults : [pattern],
  );

  return {
    patterns: uniquePatterns(expanded),
    usesDefaultBundle: isUsesDefaultBundle,
  };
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
}): ExpandedSourcePatterns {
  if (options.configured === undefined) {
    return {
      patterns: [...options.defaults],
      usesDefaultBundle: true,
    };
  }

  const isUsesDefaultBundle = options.configured.includes(DEFAULT_SOURCE_TOKEN);
  const expanded = options.configured.flatMap((pattern) =>
    pattern === DEFAULT_SOURCE_TOKEN
      ? options.defaults
      : normalizeSourceExcludePattern(pattern),
  );

  return {
    patterns: uniquePatterns(expanded),
    usesDefaultBundle: isUsesDefaultBundle,
  };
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
  return config.scope?.source ?? {};
}

function createExcludeMatchers(
  patterns: readonly string[],
): ((value: string) => boolean)[] {
  const matcherOptions = { dot: true } as const;
  const createMatcher = rawPicomatch as unknown as (
    pattern: string,
    options: { dot: boolean },
  ) => (value: string) => boolean;

  return patterns.map((pattern) => createMatcher(pattern, matcherOptions));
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

function isSelectedSourceCandidate(options: {
  configRootDir: string;
  excludeMatchers: readonly ((value: string) => boolean)[];
  filePath: string;
  includeMatcher: (value: string) => boolean;
}): boolean {
  const relativePath = toPosixPath(
    toRelativePath(options.configRootDir, options.filePath),
  );
  const isExcluded = options.excludeMatchers.some((matches) =>
    matches(relativePath),
  );

  return options.includeMatcher(relativePath) && !isExcluded;
}

export function createSourceBoundaryExclusionMatcher(
  config: ResolvedLiminaConfig,
  workspaceContext: Pick<ValidatedWorkspaceContext, 'outputRoots'>,
): (filePath: string) => boolean {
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
  const excludeMatchers = createExcludeMatchers([
    ...exclude.patterns,
    ...negativeIncludes,
  ]);
  const configRootDirectory = normalizeAbsolutePath(config.rootDir);

  return (filePath: string) => {
    const relativePath = toPosixPath(
      toRelativePath(configRootDirectory, filePath),
    );
    return excludeMatchers.some((matches) => matches(relativePath));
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
  const configured = getConfiguredSourcePatterns(config);
  const activeFrameworkFamilies =
    options?.activeFrameworkFamilies ??
    collectFrameworkFamiliesFromGraph(generatedGraph);
  const include = expandDefaultToken({
    configured: configured.include,
    defaults: collectDefaultSourceIncludePatterns(activeFrameworkFamilies),
  });
  const exclude = expandSourceExcludePatterns({
    configured: configured.exclude,
    defaults: collectDefaultSourceExcludePatterns({
      config,
      outputRoots: workspaceContext.outputRoots,
    }),
  });
  const includeMatcher = createCandidateGlobMatcher(include.patterns);
  const excludeMatchers = createExcludeMatchers(exclude.patterns);
  const configRootDirectory = normalizeAbsolutePath(config.rootDir);
  const selectionKey = createHash('sha256')
    .update(
      JSON.stringify([
        configRootDirectory,
        include.patterns,
        exclude.patterns,
        exclude.usesDefaultBundle,
        [...activeFrameworkFamilies].sort(compareCodeUnits),
      ]),
    )
    .digest('hex');
  const candidates = await collectActivatedPackageFileCandidates(
    workspaceContext,
    undefined,
    {
      ignoreForPackage: (packageDirectory) =>
        collectSafePackageDirectoryIgnores({
          configRootDir: configRootDirectory,
          excludePatterns: exclude.patterns,
          packageDirectory,
        }),
      key: selectionKey,
      matches: (filePath) =>
        isSelectedSourceCandidate({
          configRootDir: configRootDirectory,
          excludeMatchers,
          filePath,
          includeMatcher,
        }),
    },
  );

  return new Set(
    candidates.sort(
      (left, right) => Number(left > right) - Number(left < right),
    ),
  );
}
