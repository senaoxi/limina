import type { ResolvedLiminaConfig } from '#config/runner';
import {
  isLiminaArtifactPath,
  isOrdinaryTypecheckConfigPath,
} from '#core/tsconfig/actions';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath, toPosixPath } from '#utils/path';
import { formatUnknownValue, isPlainRecord } from '#utils/values';
import { existsSync, statSync } from 'node:fs';
import path from 'pathe';
import rawPicomatch from 'picomatch';
import { GraphLogger } from '../logger';
import type { GraphFinding } from './findings';
import { addRuleEntryConfigFinding } from './rule-findings';
import type { GraphRuleKindSelection, NormalizedGraphRule } from './rule-types';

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

export interface NormalizationState {
  readonly allowRawProjectPaths: boolean;
  readonly config: ResolvedLiminaConfig;
  readonly findings: GraphFinding[];
  readonly include: GraphRuleKindSelection | undefined;
  readonly rules: NormalizedGraphRule[];
  readonly selectedSourceConfigPaths: ReadonlySet<string> | undefined;
  readonly universe: SourceConfigUniverse;
  readonly warnOnUnmatched: boolean;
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

export function matchSourceConfigPattern(options: {
  allowRawProjectPaths: boolean;
  config: ResolvedLiminaConfig;
  field: string;
  findings: GraphFinding[];
  rawPattern: string;
  universe: SourceConfigUniverse;
  warnOnUnmatched: boolean;
}): { readonly matched: string[]; readonly valid: boolean } {
  const { config, field, findings, universe } = options;
  const trimmed = options.rawPattern.trim();
  const reportInvalid = (reason: string) => {
    addRuleEntryConfigFinding({
      config,
      details: [
        `  field: ${field}`,
        `  path: ${options.rawPattern}`,
        `  reason: ${reason}`,
      ],
      findings,
      reason,
    });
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
    const resolved = normalizeAbsolutePath(
      path.resolve(config.rootDir, trimmed),
    );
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
    GraphLogger.warn(
      `Graph rule pattern "${trimmed}" at ${field} matched 0 active source configs.`,
    );
  }
  return { matched, valid: true };
}

export function addConfigFinding(options: {
  details: readonly string[];
  reason: string;
  state: NormalizationState;
}): void {
  addRuleEntryConfigFinding({
    config: options.state.config,
    details: options.details,
    findings: options.state.findings,
    reason: options.reason,
  });
}

export function isRuleKindEnabled(
  include: GraphRuleKindSelection | undefined,
  kind: keyof GraphRuleKindSelection,
): boolean {
  return include === undefined || include[kind] !== false;
}

export function addUnknownFields(options: {
  allowedKeys: ReadonlySet<string>;
  fieldPrefix: string;
  record: Record<string, unknown>;
  reason: string;
  state: NormalizationState;
}): void {
  for (const [key, value] of Object.entries(options.record)) {
    if (options.allowedKeys.has(key)) {
      continue;
    }
    addConfigFinding({
      details: [
        `  field: ${options.fieldPrefix}.${key}`,
        `  value: ${formatUnknownValue(value)}`,
        `  reason: ${options.reason}`,
      ],
      reason: options.reason,
      state: options.state,
    });
  }
}

export function getRuleRecord(options: {
  field: string;
  rawRule: unknown;
  state: NormalizationState;
}): Record<string, unknown> | null {
  if (isPlainRecord(options.rawRule)) {
    return options.rawRule;
  }
  const reason = 'each graph rule must be an object.';
  addConfigFinding({
    details: [
      `  field: ${options.field}`,
      `  value: ${formatUnknownValue(options.rawRule)}`,
      `  reason: ${reason}`,
    ],
    reason,
    state: options.state,
  });
  return null;
}

export function getRuleSection(options: {
  ruleField: string;
  rawRule: Record<string, unknown>;
  section: 'allow' | 'deny';
  state: NormalizationState;
}): Record<string, unknown> | undefined {
  const value = options.rawRule[options.section];
  if (value === undefined) {
    return undefined;
  }
  if (isPlainRecord(value)) {
    return value;
  }
  const reason = `graph rule ${options.section} must be an object.`;
  addConfigFinding({
    details: [
      `  field: ${options.ruleField}.${options.section}`,
      `  value: ${formatUnknownValue(value)}`,
      `  reason: ${reason}`,
    ],
    reason,
    state: options.state,
  });
  return undefined;
}
