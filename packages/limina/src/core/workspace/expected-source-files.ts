import ignore from 'ignore';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'pathe';
import rawPicomatch from 'picomatch';
import { escapePath } from 'tinyglobby';

import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { readAnalysisInput } from '#utils/analysis-input';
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

const DEFAULT_SOURCE_TOKEN = '...' as const;

const defaultSourceInclude = [
  '**/*.ts',
  '**/*.tsx',
  '**/*.d.ts',
  '**/*.cts',
  '**/*.d.cts',
  '**/*.mts',
  '**/*.d.mts',
] as const;

const defaultSourceExclude = [
  'node_modules',
  'bower_components',
  'jspm_packages',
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

function readOptionalGitignoreText(gitignorePath: string): string | undefined {
  try {
    return readFileSync(gitignorePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw error;
  }
}

interface OptionalGitignoreObservation {
  readonly content: string | undefined;
  readonly filter: ((filePath: string) => boolean) | null;
}

function createGitignoreFilter(
  config: ResolvedLiminaConfig,
): OptionalGitignoreObservation {
  const gitignorePath = normalizeAbsolutePath(
    path.join(config.rootDir, '.gitignore'),
  );
  const content = readAnalysisInput(
    gitignorePath,
    () => readOptionalGitignoreText(gitignorePath),
    'content',
  );

  if (content === undefined) {
    return { content: undefined, filter: null };
  }

  const matcher = ignore().add(content);

  return {
    content,
    filter: (filePath) =>
      matcher.ignores(toPosixPath(toRelativePath(config.rootDir, filePath))),
  };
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
      if (!segment.includes('/') && isPlainPathSegment(segment)) {
        ignores.add(`**/${escapePath(segment)}/**`);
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

function isVisibleThroughGitignore(options: {
  configRootDir: string;
  filePath: string;
  gitignoreFilter: ((filePath: string) => boolean) | null;
}): boolean {
  return (
    !isPathInsideDirectory(options.filePath, options.configRootDir) ||
    options.gitignoreFilter === null ||
    !options.gitignoreFilter(options.filePath)
  );
}

function createOptionalGitignoreFilter(
  config: ResolvedLiminaConfig,
  isUsesDefaultBundleValue: boolean,
): OptionalGitignoreObservation {
  return isUsesDefaultBundleValue
    ? createGitignoreFilter(config)
    : { content: undefined, filter: null };
}

export async function collectExpectedSourceFiles(
  config: ResolvedLiminaConfig,
  _generatedGraph: GeneratedTsconfigGraphResult | undefined,
  workspaceContext: ValidatedWorkspaceContext,
): Promise<Set<string>> {
  const configured = getConfiguredSourcePatterns(config);
  const include = expandDefaultToken({
    configured: configured.include,
    defaults: defaultSourceInclude,
  });
  const exclude = expandSourceExcludePatterns({
    configured: configured.exclude,
    defaults: collectDefaultSourceExcludePatterns({
      config,
      outputRoots: workspaceContext.outputRoots,
    }),
  });
  const gitignore = createOptionalGitignoreFilter(
    config,
    exclude.usesDefaultBundle,
  );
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
        gitignore.content ?? null,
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
        }) &&
        isVisibleThroughGitignore({
          configRootDir: configRootDirectory,
          filePath,
          gitignoreFilter: gitignore.filter,
        }),
    },
  );

  return new Set(
    candidates.sort(
      (left, right) => Number(left > right) - Number(left < right),
    ),
  );
}
