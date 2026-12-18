import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import {
  isLiminaArtifactPath,
  isOrdinaryTypecheckConfigPath,
} from '#core/tsconfig/actions';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath, toPosixPath } from '#utils/path';
import { isNonEmptyString } from '#utils/values';
import { existsSync, statSync } from 'node:fs';
import path from 'pathe';
import rawPicomatch from 'picomatch';

const picomatch = rawPicomatch as unknown as ((
  pattern: string,
  options: { dot: boolean; posix: boolean; posixSlashes: boolean },
) => (value: string) => boolean) & {
  scan: (pattern: string) => { isGlob: boolean };
};

export interface SourceConfigUniverseEntry {
  readonly absolutePath: string;
  readonly relativePath: string;
}

export interface SourceConfigUniverse {
  readonly absoluteToRelative: ReadonlyMap<string, string>;
  readonly dtsToSource: ReadonlyMap<string, string>;
  readonly entries: readonly SourceConfigUniverseEntry[];
  readonly solutionConfigPaths: ReadonlySet<string>;
}

export interface SourceConfigPatternInvalid {
  readonly field: string;
  readonly rawPattern: string;
  readonly reason: string;
}

export interface SourceConfigFieldInvalid {
  readonly field: string;
  readonly reason: string;
  readonly value: unknown;
}

export interface SourceConfigPatternUnmatched {
  readonly field: string;
  readonly pattern: string;
}

export function createGeneratedGraphPathAliases(
  generatedGraph: GeneratedTsconfigGraphResult,
): Map<string, string> {
  return new Map(
    generatedGraph.sourceToDts
      .values()
      .flatMap((sourceToDts) => [...sourceToDts]),
  );
}

export function buildSourceConfigUniverse(options: {
  config: ResolvedLiminaConfig;
  projectPathAliases?: ReadonlyMap<string, string | readonly string[]>;
  projectPaths: readonly string[];
  solutionConfigPaths?: ReadonlySet<string>;
  sourceConfigPaths?: Iterable<string>;
}): { allowRawProjectPaths: boolean; universe: SourceConfigUniverse } {
  const solutionConfigPaths = new Set<string>(
    options.solutionConfigPaths === undefined
      ? []
      : [...options.solutionConfigPaths].map(normalizeAbsolutePath),
  );
  const absoluteToRelative = new Map<string, string>();
  const dtsToSource = new Map<string, string>();
  const registerSource = (rawPath: string) => {
    const absolutePath = normalizeAbsolutePath(rawPath);
    if (solutionConfigPaths.has(absolutePath)) return;
    if (!absoluteToRelative.has(absolutePath)) {
      absoluteToRelative.set(
        absolutePath,
        toPosixPath(path.relative(options.config.rootDir, absolutePath)),
      );
    }
  };
  if (options.projectPathAliases !== undefined) {
    for (const [source, targets] of options.projectPathAliases) {
      const normalizedSource = normalizeAbsolutePath(source);
      registerSource(normalizedSource);
      const list = typeof targets === 'string' ? [targets] : targets;
      for (const target of list) {
        dtsToSource.set(normalizeAbsolutePath(target), normalizedSource);
      }
    }
  }
  if (options.sourceConfigPaths !== undefined) {
    for (const source of options.sourceConfigPaths) {
      registerSource(source);
    }
  }
  const isAllowRawProjectPaths =
    options.projectPathAliases === undefined &&
    options.sourceConfigPaths === undefined;
  if (isAllowRawProjectPaths) {
    for (const projectPath of options.projectPaths) {
      registerSource(projectPath);
    }
  }
  const entries: SourceConfigUniverseEntry[] = [...absoluteToRelative]
    .map(([absolutePath, relativePath]) => ({ absolutePath, relativePath }))
    .sort((left, right) =>
      compareCodeUnits(left.relativePath, right.relativePath),
    );
  return {
    allowRawProjectPaths: isAllowRawProjectPaths,
    universe: {
      absoluteToRelative,
      dtsToSource,
      entries,
      solutionConfigPaths,
    },
  };
}

function normalizePatternText(raw: string): string {
  let normalized = raw.replaceAll('\\', '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function isGlobPattern(normalized: string): boolean {
  return picomatch.scan(normalized).isGlob || /[*?[\]{}]/u.test(normalized);
}

function isExistingDirectory(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function matchLiteralSourceConfig(options: {
  allowRawProjectPaths: boolean;
  config: ResolvedLiminaConfig;
  reportInvalid: (reason: string) => {
    readonly matched: string[];
    readonly valid: boolean;
  };
  trimmed: string;
  universe: SourceConfigUniverse;
}): { readonly matched: string[]; readonly valid: boolean } {
  const { config, reportInvalid, trimmed, universe } = options;
  const resolved = normalizeAbsolutePath(path.resolve(config.rootDir, trimmed));
  if (
    !options.allowRawProjectPaths &&
    isLiminaArtifactPath(resolved, config.rootDir)
  ) {
    return reportInvalid(
      'must point to a source tsconfig, not a generated .limina declaration config.',
    );
  }
  if (universe.solutionConfigPaths.has(resolved)) {
    return reportInvalid(
      'must point to a source tsconfig, not a solution config.',
    );
  }
  if (isExistingDirectory(resolved)) {
    return reportInvalid(
      'must explicitly specify a tsconfig filename or glob wildcard; bare directory paths are not supported.',
    );
  }
  if (!isOrdinaryTypecheckConfigPath(resolved)) {
    return reportInvalid(
      'must explicitly specify a tsconfig filename (tsconfig*.json) or glob wildcard; bare directory paths are not supported.',
    );
  }
  return universe.absoluteToRelative.has(resolved)
    ? { matched: [resolved], valid: true }
    : reportInvalid(
        'must point to an active source tsconfig reachable from a checker entry.',
      );
}

export function matchSourceConfigPattern(options: {
  allowRawProjectPaths: boolean;
  config: ResolvedLiminaConfig;
  field: string;
  onInvalid: (info: SourceConfigPatternInvalid) => void;
  onUnmatched?: (info: SourceConfigPatternUnmatched) => void;
  rawPattern: string;
  universe: SourceConfigUniverse;
  warnOnUnmatched: boolean;
}): { readonly matched: string[]; readonly valid: boolean } {
  const { config, field, universe } = options;
  const trimmed = options.rawPattern.trim();
  const reportInvalid = (reason: string) => {
    options.onInvalid({ field, rawPattern: options.rawPattern, reason });
    return { matched: [], valid: false };
  };

  if (trimmed.length === 0) {
    return reportInvalid('path pattern must be a non-empty string.');
  }
  const normalized = normalizePatternText(trimmed);
  if (normalized.length === 0 || normalized.endsWith('/')) {
    return reportInvalid(
      'must explicitly specify a tsconfig filename or glob wildcard; bare directory paths are not supported.',
    );
  }

  if (!isGlobPattern(normalized)) {
    return matchLiteralSourceConfig({
      allowRawProjectPaths: options.allowRawProjectPaths,
      config,
      reportInvalid,
      trimmed,
      universe,
    });
  }

  let isMatch: (value: string) => boolean;
  try {
    isMatch = picomatch(normalized, {
      dot: false,
      posix: true,
      posixSlashes: true,
    });
  } catch (error) {
    return reportInvalid(
      `invalid glob pattern: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const matched = universe.entries
    .filter((entry) => isMatch(entry.relativePath))
    .map((entry) => entry.absolutePath);
  if (matched.length === 0 && options.warnOnUnmatched) {
    options.onUnmatched?.({ field, pattern: trimmed });
  }
  return { matched, valid: true };
}

export function normalizeFromPatterns(options: {
  allowRawProjectPaths: boolean;
  config: ResolvedLiminaConfig;
  emptyReason: string;
  onInvalidField: (info: SourceConfigFieldInvalid) => void;
  onInvalidPattern: (info: SourceConfigPatternInvalid) => void;
  onUnmatched?: (info: SourceConfigPatternUnmatched) => void;
  rawFrom: unknown;
  ruleField: string;
  universe: SourceConfigUniverse;
  warnOnUnmatched: boolean;
}): {
  readonly fromPatterns: string[];
  readonly fromSources: Set<string>;
  readonly valid: boolean;
} {
  const { rawFrom, ruleField } = options;
  const field = `${ruleField}.from`;
  const report = (reason: string, value: unknown) => {
    options.onInvalidField({ field, reason, value });
    return { fromPatterns: [], fromSources: new Set<string>(), valid: false };
  };

  let rawPatterns: unknown[];
  if (typeof rawFrom === 'string') {
    rawPatterns = [rawFrom];
  } else if (Array.isArray(rawFrom)) {
    if (rawFrom.length === 0) {
      return report(options.emptyReason, rawFrom);
    }
    rawPatterns = rawFrom;
  } else {
    return report(options.emptyReason, rawFrom);
  }

  const fromPatterns: string[] = [];
  const fromSources = new Set<string>();
  let isAllValid = true;
  for (const [index, entry] of rawPatterns.entries()) {
    const entryField = Array.isArray(rawFrom) ? `${field}[${index}]` : field;
    if (!isNonEmptyString(entry)) {
      options.onInvalidField({
        field: entryField,
        reason: 'from entries must be non-empty strings.',
        value: entry,
      });
      isAllValid = false;
      continue;
    }
    const resolution = matchSourceConfigPattern({
      allowRawProjectPaths: options.allowRawProjectPaths,
      config: options.config,
      field: entryField,
      onInvalid: options.onInvalidPattern,
      onUnmatched: options.onUnmatched,
      rawPattern: entry,
      universe: options.universe,
      warnOnUnmatched: options.warnOnUnmatched,
    });
    if (!resolution.valid) {
      isAllValid = false;
      continue;
    }
    fromPatterns.push(entry.trim());
    for (const source of resolution.matched) fromSources.add(source);
  }
  return { fromPatterns, fromSources, valid: isAllValid };
}
