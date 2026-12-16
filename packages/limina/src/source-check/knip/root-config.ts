import type { ResolvedLiminaConfig } from '#config/runner';
import { getManifestPackageName } from '#core/workspace/actions';
import { observeAnalysisRead } from '#utils/analysis-input';
import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { digestFile, verifiedCheckFileDigest } from '#utils/file-digest';
import {
  normalizeAbsolutePath,
  normalizeSlashes,
  toRelativePath,
} from '#utils/path';
import { formatUnknownValue, isPlainRecord } from '#utils/values';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import path from 'pathe';
import picomatch from 'picomatch';
import { createSourceKnipConfigFinding, type SourceFinding } from '../findings';
import type { KnipConfig, KnipWorkspaceConfig } from './types';

export interface KnipConfiguredFields {
  readonly hasEntry: boolean;
  readonly hasIgnoreDependencies: boolean;
  readonly hasIgnoreFiles: boolean;
}

export interface LoadedRootKnipConfig {
  readonly filePath: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

// Top-level keys that must be folded into workspaces["."] in single-package configs.
// Keep ignoreIssues, ignoreExportsUsedInFile, ignoreGlobalBinaries, and
// includeEntryExports at top level because Knip's ConfigurationChief reads
// root ignoreIssues only from top level and inherits the others automatically.
const topLevelWorkspaceKeys = new Set([
  'entry',
  'ignore',
  'ignoreBinaries',
  'ignoreDependencies',
  'ignoreFiles',
  'ignoreMembers',
  'ignoreUnresolved',
  'paths',
  'project',
]);

const topLevelFoldedToRootKeys = new Set([
  'entry',
  'ignoreBinaries',
  'ignoreDependencies',
  'ignoreUnresolved',
  'paths',
  'project',
]);

const topLevelRootIgnoreMergeKeys = [
  'ignoreBinaries',
  'ignoreDependencies',
  'ignoreUnresolved',
] as const;

export function getRootKnipConfigPath(config: ResolvedLiminaConfig): string {
  return normalizeAbsolutePath(
    path.join(config.governanceRoot.rootDir, 'knip.json'),
  );
}

function getErrorCode(error: unknown): string {
  return error instanceof Error && 'code' in error && error.code !== undefined
    ? String(error.code)
    : 'UNKNOWN';
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function inspectRootKnipConfigFile(
  filePath: string,
):
  | { kind: 'missing' }
  | { kind: 'dangling-symlink' }
  | { kind: 'non-file' }
  | { kind: 'file' }
  | { kind: 'error'; code: string; message: string } {
  try {
    const linkStat = lstatSync(filePath, { throwIfNoEntry: false });
    if (linkStat === undefined) {
      return { kind: 'missing' };
    }
    if (linkStat.isSymbolicLink()) {
      const targetStat = statSync(filePath, { throwIfNoEntry: false });
      if (targetStat === undefined) {
        return { kind: 'dangling-symlink' };
      }
      return { kind: targetStat.isFile() ? 'file' : 'non-file' };
    }
    return { kind: linkStat.isFile() ? 'file' : 'non-file' };
  } catch (error) {
    return {
      kind: 'error',
      code: getErrorCode(error),
      message: getErrorMessage(error),
    };
  }
}

function readRootKnipConfigDigest(filePath: string): string {
  const state = inspectRootKnipConfigFile(filePath);
  if (state.kind === 'error') {
    return `error:${state.code}`;
  }
  if (state.kind !== 'file') {
    return state.kind;
  }
  try {
    return `file:${digestFile(filePath).hash}`;
  } catch (error) {
    return `error:${getErrorCode(error)}`;
  }
}

export function observeRootKnipConfigFile(
  filePath: string,
  verified?: {
    verifiedContentDigest(file: string, stamp: string): string | undefined;
  },
): string {
  const read = () => readRootKnipConfigDigest(filePath);
  const before = configFileStamp(filePath);
  const knownHash =
    before === undefined
      ? undefined
      : (verified?.verifiedContentDigest(filePath, before) ??
        verifiedCheckFileDigest(filePath, before));
  const { value, configStamp } =
    knownHash === undefined
      ? readStampedConfig(filePath, read, before)
      : { value: `file:${knownHash}`, configStamp: before };
  observeAnalysisRead({
    path: filePath,
    key: JSON.stringify(['source-knip-root-config', filePath]),
    configStamp: value.startsWith('file:') ? configStamp : undefined,
    value,
    read,
  });
  return value;
}

function createRootKnipConfigFinding(options: {
  config: ResolvedLiminaConfig;
  field: string;
  filePath: string;
  reason: string;
  value?: unknown;
}): SourceFinding {
  const title = 'Invalid root Knip config file';
  const relativeFile = toRelativePath(options.config.rootDir, options.filePath);
  const lines = [
    `${title}:`,
    `  field: ${options.field}`,
    `  file: ${relativeFile}`,
    `  reason: ${options.reason}`,
  ];
  if (options.value !== undefined) {
    lines.push(`  value: ${formatUnknownValue(options.value)}`);
  }
  return createSourceKnipConfigFinding({
    field: options.field,
    file: relativeFile,
    kind: 'root-config',
    lines,
    packageJsonPath: options.config.governanceRoot.manifestPath,
    packageName:
      getManifestPackageName(options.config.governanceRoot.manifest) ??
      undefined,
    reason: options.reason,
    title,
    value: options.value,
  });
}

function isValidRootKnipWorkspaces(options: {
  config: ResolvedLiminaConfig;
  filePath: string;
  findings: SourceFinding[];
  workspaces: unknown;
}): boolean {
  if (options.workspaces === undefined) {
    return true;
  }
  if (!isPlainRecord(options.workspaces)) {
    options.findings.push(
      createRootKnipConfigFinding({
        config: options.config,
        field: 'knip.json.workspaces',
        filePath: options.filePath,
        reason: 'workspaces in root knip.json must be a plain object.',
        value: options.workspaces,
      }),
    );
    return false;
  }
  let isValid = true;
  for (const [workspaceKey, workspaceValue] of Object.entries(
    options.workspaces,
  )) {
    if (isPlainRecord(workspaceValue)) {
      continue;
    }
    isValid = false;
    options.findings.push(
      createRootKnipConfigFinding({
        config: options.config,
        field: `knip.json.workspaces[${JSON.stringify(workspaceKey)}]`,
        filePath: options.filePath,
        reason:
          'each workspace entry in root knip.json must be a plain object.',
        value: workspaceValue,
      }),
    );
  }
  return isValid;
}

export function loadRootKnipConfig(options: {
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
}): LoadedRootKnipConfig | null {
  const filePath = getRootKnipConfigPath(options.config);
  const state = inspectRootKnipConfigFile(filePath);
  if (state.kind === 'missing') {
    return null;
  }
  if (state.kind === 'dangling-symlink') {
    options.findings.push(
      createRootKnipConfigFinding({
        config: options.config,
        field: 'knip.json',
        filePath,
        reason: 'root knip.json is a dangling symlink.',
      }),
    );
    return null;
  }
  if (state.kind === 'non-file') {
    options.findings.push(
      createRootKnipConfigFinding({
        config: options.config,
        field: 'knip.json',
        filePath,
        reason: 'root knip.json must be a regular file.',
      }),
    );
    return null;
  }
  if (state.kind === 'error') {
    options.findings.push(
      createRootKnipConfigFinding({
        config: options.config,
        field: 'knip.json',
        filePath,
        reason: `unable to inspect root knip.json: ${state.message}`,
      }),
    );
    return null;
  }

  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (error) {
    options.findings.push(
      createRootKnipConfigFinding({
        config: options.config,
        field: 'knip.json',
        filePath,
        reason: `unable to read root knip.json: ${getErrorMessage(error)}`,
      }),
    );
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    options.findings.push(
      createRootKnipConfigFinding({
        config: options.config,
        field: 'knip.json',
        filePath,
        reason: `root knip.json is not valid JSON: ${getErrorMessage(error)}`,
      }),
    );
    return null;
  }

  if (!isPlainRecord(parsed)) {
    options.findings.push(
      createRootKnipConfigFinding({
        config: options.config,
        field: 'knip.json',
        filePath,
        reason: 'root knip.json must contain a top-level JSON object.',
        value: parsed,
      }),
    );
    return null;
  }

  if (
    !isValidRootKnipWorkspaces({
      config: options.config,
      filePath,
      findings: options.findings,
      workspaces: parsed.workspaces,
    })
  ) {
    return null;
  }

  return { filePath, raw: parsed };
}

function normalizeWorkspacePattern(pattern: string): string {
  let normalized = normalizeSlashes(pattern.trim());
  while (normalized.startsWith('./') && normalized.length > 2) {
    normalized = normalized.slice(2);
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized === './' ? '.' : normalized;
}

function isGlobPattern(pattern: string): boolean {
  return /[*?[\]{}]/u.test(pattern);
}

function compareWorkspacePatternSpecificity(
  left: string,
  right: string,
): number {
  const leftSegments = left.split('/');
  const rightSegments = right.split('/');
  if (leftSegments.length !== rightSegments.length) {
    return leftSegments.length - rightSegments.length;
  }
  const isLeftGlob = isGlobPattern(left);
  const isRightGlob = isGlobPattern(right);
  if (isLeftGlob !== isRightGlob) {
    return isLeftGlob ? -1 : 1;
  }
  return left.length - right.length;
}

function extractTopLevelWorkspaceFields(
  raw: Readonly<Record<string, unknown>>,
  isIncludeGlobalIgnores: boolean,
): KnipWorkspaceConfig {
  const keys = isIncludeGlobalIgnores
    ? topLevelWorkspaceKeys
    : topLevelFoldedToRootKeys;
  const extracted: KnipWorkspaceConfig = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined && keys.has(key)) {
      extracted[key] = value;
    }
  }
  return extracted;
}

function mergeRootIgnoreArrays(
  workspaceValue: unknown,
  topLevelValue: unknown,
): unknown {
  if (workspaceValue === undefined) {
    return topLevelValue;
  }
  if (topLevelValue === undefined) {
    return workspaceValue;
  }
  return Array.isArray(workspaceValue) && Array.isArray(topLevelValue)
    ? [...new Set([...workspaceValue, ...topLevelValue])]
    : workspaceValue;
}

function mergeTopLevelRootIgnores(
  raw: Readonly<Record<string, unknown>>,
  workspaceConfig: KnipWorkspaceConfig,
): KnipWorkspaceConfig {
  const merged: Record<string, unknown> = { ...workspaceConfig };
  for (const key of topLevelRootIgnoreMergeKeys) {
    if (raw[key] !== undefined) {
      merged[key] = mergeRootIgnoreArrays(merged[key], raw[key]);
    }
  }
  return merged as KnipWorkspaceConfig;
}

function matchRawWorkspaceEntry(
  rawWorkspaces: Readonly<Record<string, unknown>>,
  workspaceKey: string,
): KnipWorkspaceConfig | undefined {
  const normalizedTarget = normalizeWorkspacePattern(workspaceKey);
  const candidates = Object.entries(rawWorkspaces)
    .filter((entry): entry is [string, KnipWorkspaceConfig] =>
      isPlainRecord(entry[1]),
    )
    .map(([rawKey, value]) => ({
      normalized: normalizeWorkspacePattern(rawKey),
      value,
    }));

  const exact = candidates.find(
    (candidate) => candidate.normalized === normalizedTarget,
  );
  if (exact !== undefined) {
    return { ...exact.value };
  }

  const matched = candidates
    .filter((candidate) => isGlobPattern(candidate.normalized))
    .sort((left, right) =>
      compareWorkspacePatternSpecificity(right.normalized, left.normalized),
    )
    .find((candidate) =>
      picomatch.isMatch(normalizedTarget, candidate.normalized),
    );

  return matched === undefined ? undefined : { ...matched.value };
}

export function resolveRootKnipWorkspaceConfig(
  rootConfig: LoadedRootKnipConfig | null | undefined,
  workspaceKey: string,
  options: { readonly isSingleWorkspace?: boolean } = {},
): KnipWorkspaceConfig | undefined {
  if (rootConfig === null || rootConfig === undefined) {
    return undefined;
  }
  const { raw } = rootConfig;
  const normalizedKey = normalizeWorkspacePattern(workspaceKey);
  const rawWorkspaces = isPlainRecord(raw.workspaces)
    ? raw.workspaces
    : undefined;

  if (rawWorkspaces !== undefined) {
    const matched = matchRawWorkspaceEntry(rawWorkspaces, normalizedKey);
    if (normalizedKey === '.') {
      if (matched !== undefined) {
        return mergeTopLevelRootIgnores(raw, matched);
      }
      const topIgnores = mergeTopLevelRootIgnores(raw, {});
      return Object.keys(topIgnores).length > 0 ? topIgnores : undefined;
    }
    return matched;
  }

  if (normalizedKey === '.') {
    const topWorkspace = extractTopLevelWorkspaceFields(
      raw,
      options.isSingleWorkspace ?? false,
    );
    return Object.keys(topWorkspace).length > 0 ? topWorkspace : undefined;
  }

  return undefined;
}

export function hasDefinedProperty(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): boolean {
  return (
    record !== undefined &&
    Object.hasOwn(record, key) &&
    record[key] !== undefined
  );
}

function filterIgnoreWorkspaces(
  value: unknown,
  activeWorkspaceKeys: ReadonlySet<string>,
): unknown {
  if (!Array.isArray(value)) {
    return value;
  }
  const active = [...activeWorkspaceKeys].map(normalizeWorkspacePattern);
  const filtered = value.filter((entry) => {
    if (typeof entry !== 'string') {
      return true;
    }
    const normalizedPattern = normalizeWorkspacePattern(
      entry.endsWith('!') ? entry.slice(0, -1) : entry,
    );
    return active.every(
      (workspaceKey) =>
        workspaceKey !== normalizedPattern &&
        !picomatch.isMatch(workspaceKey, normalizedPattern),
    );
  });
  return filtered.length > 0 ? filtered : undefined;
}

export function createBaseKnipConfigFromRoot(options: {
  activeWorkspaceKeys: ReadonlySet<string>;
  hasRootWorkspace: boolean;
  rootConfig: LoadedRootKnipConfig | null | undefined;
}): KnipConfig {
  const defaultSchema = 'https://unpkg.com/knip@6/schema.json';
  const rootConfig = options.rootConfig;
  if (rootConfig === null || rootConfig === undefined) {
    return { $schema: defaultSchema };
  }

  const base: Record<string, unknown> = {
    $schema:
      typeof rootConfig.raw.$schema === 'string'
        ? rootConfig.raw.$schema
        : defaultSchema,
  };
  const isSinglePackageTopLevel =
    options.activeWorkspaceKeys.size <= 1 &&
    !isPlainRecord(rootConfig.raw.workspaces);

  for (const [key, value] of Object.entries(rootConfig.raw)) {
    if (value === undefined || key === '$schema' || key === 'workspaces') {
      continue;
    }
    // Limina passes explicit --include flags and only consumes dependencies/files.
    if (key === 'include') {
      continue;
    }
    if (options.hasRootWorkspace && topLevelFoldedToRootKeys.has(key)) {
      continue;
    }
    if (
      isSinglePackageTopLevel &&
      options.hasRootWorkspace &&
      topLevelWorkspaceKeys.has(key)
    ) {
      continue;
    }
    if (key === 'ignoreWorkspaces') {
      const filtered = filterIgnoreWorkspaces(
        value,
        options.activeWorkspaceKeys,
      );
      if (filtered !== undefined) {
        base.ignoreWorkspaces = filtered;
      }
      continue;
    }
    base[key] = value;
  }

  return base as KnipConfig;
}
