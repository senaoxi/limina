import type { BuildCheckerPreset, ResolvedCheckerConfig } from '#config/runner';
import {
  isDefaultTsconfigPath,
  isLiminaArtifactPath,
  resolveProjectConfigPath,
} from '#core/tsconfig/actions';
import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  toRelativePath,
} from '#utils/path';
import { existsSync, statSync } from 'node:fs';
import path from 'pathe';

type BuildCommand = 'build' | 'checker build';

interface BuildConfigRequest {
  command?: BuildCommand;
  configPath?: string;
  cwd: string;
  project?: string;
  rootDir: string;
}

interface BuildConfigValidation {
  command: BuildCommand;
  rootDir: string;
  targetConfigPath: string;
}

function getParentDirectory(directory: string): string | null {
  const parent = path.dirname(directory);
  return parent === directory ? null : parent;
}

function getExistingDefaultConfig(directory: string): string | null {
  const candidatePath = path.join(directory, 'tsconfig.json');
  return existsSync(candidatePath)
    ? normalizeAbsolutePath(candidatePath)
    : null;
}

function continueNearestSearch(options: {
  parent: string | null;
  rootDir: string;
}): string | null {
  if (options.parent === null) return null;
  return findNearestAt({
    currentDir: options.parent,
    rootDir: options.rootDir,
  });
}

function findNearestAt(options: {
  currentDir: string;
  rootDir: string;
}): string | null {
  if (!isPathInsideDirectory(options.currentDir, options.rootDir)) return null;
  const candidatePath = getExistingDefaultConfig(options.currentDir);
  if (candidatePath !== null) return candidatePath;
  return continueNearestSearch({
    parent: getParentDirectory(options.currentDir),
    rootDir: options.rootDir,
  });
}

function findNearestDefaultTsconfig(options: {
  rootDir: string;
  startDir: string;
}): string | null {
  return findNearestAt({
    currentDir: normalizeAbsolutePath(options.startDir),
    rootDir: normalizeAbsolutePath(options.rootDir),
  });
}

export function resolveOutputBuildTarget(
  cwd: string,
  target = 'tsconfig.json',
): string {
  if (target === '') {
    throw new Error('limina build requires a nonempty target when specified.');
  }
  // Keep the default a file path even when a directory is named tsconfig.json.
  return isDefaultTsconfigPath(target)
    ? normalizeAbsolutePath(path.resolve(cwd, target))
    : resolveProjectConfigPath(cwd, target);
}

function resolveRequestedConfigPath(
  options: BuildConfigRequest,
): string | null {
  const {
    command = 'checker build',
    cwd,
    rootDir,
    configPath,
    project,
  } = options;
  const target = configPath ?? project;
  if (command === 'checker build' && target === undefined) {
    return findNearestDefaultTsconfig({ rootDir, startDir: cwd });
  }
  const resolve =
    command === 'build' ? resolveOutputBuildTarget : resolveProjectConfigPath;
  const resolved = resolve(cwd, target);
  if (configPath === undefined || project === undefined) return resolved;
  const projectPath = resolve(cwd, project);
  if (resolved === projectPath) return resolved;
  throw new Error(
    [
      `Conflicting ${command} config arguments:`,
      `  config: ${toRelativePath(rootDir, resolved)}`,
      `  project: ${toRelativePath(rootDir, projectPath)}`,
      `  reason: positional ${command} config and internal project config must refer to the same path when both are provided.`,
    ].join('\n'),
  );
}

function requireResolvedConfigPath(options: {
  cwd: string;
  rootDir: string;
  targetConfigPath: string | null;
}): string {
  if (options.targetConfigPath !== null) return options.targetConfigPath;
  throw new Error(
    [
      'Unable to resolve build tsconfig:',
      `  cwd: ${toRelativePath(options.rootDir, options.cwd)}`,
      '  reason: no tsconfig.json was found in this directory or its workspace parents.',
      '  fix: run limina checker build <config>.',
    ].join('\n'),
  );
}

function assertConfigExists(options: BuildConfigValidation): void {
  if (existsSync(options.targetConfigPath)) return;
  throw new Error(
    [
      'Unable to resolve build tsconfig:',
      `  config: ${toRelativePath(options.rootDir, options.targetConfigPath)}`,
      '  reason: the requested source tsconfig does not exist.',
    ].join('\n'),
  );
}

function assertConfigIsFile(options: BuildConfigValidation): void {
  if (!statSync(options.targetConfigPath).isDirectory()) return;
  throw new Error(
    [
      'Unable to resolve build tsconfig:',
      `  config: ${toRelativePath(options.rootDir, options.targetConfigPath)}`,
      '  reason: expected a tsconfig*.json file, but received a directory.',
    ].join('\n'),
  );
}

function assertConfigInsideRoot(options: BuildConfigValidation): void {
  if (isPathInsideDirectory(options.targetConfigPath, options.rootDir)) return;
  throw new Error(
    [
      `Invalid ${options.command} config:`,
      `  config: ${options.targetConfigPath}`,
      `  reason: build projects must be inside the Limina workspace root at ${options.rootDir}.`,
    ].join('\n'),
  );
}

function assertJsonConfig(options: BuildConfigValidation): void {
  if (options.targetConfigPath.endsWith('.json')) return;
  throw new Error(
    [
      `Invalid ${options.command} config:`,
      `  config: ${toRelativePath(options.rootDir, options.targetConfigPath)}`,
      `  reason: limina ${options.command} expects a JSON config file.`,
    ].join('\n'),
  );
}

function assertUserConfig(options: BuildConfigValidation): void {
  if (!isLiminaArtifactPath(options.targetConfigPath, options.rootDir)) return;
  throw new Error(
    [
      `Invalid ${options.command} config:`,
      `  config: ${toRelativePath(options.rootDir, options.targetConfigPath)}`,
      '  reason: .limina generated configs are internal build artifacts, not user build inputs.',
    ].join('\n'),
  );
}

export function resolveBuildConfigPath(options: BuildConfigRequest): string {
  const targetConfigPath = requireResolvedConfigPath({
    cwd: options.cwd,
    rootDir: options.rootDir,
    targetConfigPath: resolveRequestedConfigPath(options),
  });
  const validation: BuildConfigValidation = {
    command: options.command ?? 'checker build',
    rootDir: options.rootDir,
    targetConfigPath,
  };
  assertConfigExists(validation);
  assertConfigIsFile(validation);
  assertConfigInsideRoot(validation);
  assertJsonConfig(validation);
  assertUserConfig(validation);
  return targetConfigPath;
}

export function formatTypecheckOnlyBuildProblem(options: {
  checkers: readonly ResolvedCheckerConfig[];
  projectRootDir: string;
  sourceConfigPath: string;
}): string {
  return [
    'No build-capable Limina checker found for source tsconfig:',
    `  config: ${toRelativePath(
      options.projectRootDir,
      options.sourceConfigPath,
    )}`,
    '  reason: the matching checker(s) are typecheck-only and cannot run checker build.',
    '  matching checkers:',
    ...options.checkers.map(
      (checker) => `    - regions.checkers.${checker.name} (${checker.name})`,
    ),
    '  fix: configure a build-capable checker such as tsc, tsgo, or vue-tsc for this tsconfig.',
  ].join('\n');
}

export function formatManagedBuildCheckerSelectionProblem(options: {
  availableCheckers: readonly string[];
  projectRootDir: string;
  selectedChecker: BuildCheckerPreset;
  sourceConfigPath: string;
}): string {
  const presets =
    options.availableCheckers.length === 0
      ? ['  available presets: none']
      : [
          '  available presets:',
          ...options.availableCheckers.map((checker) => `    - ${checker}`),
        ];
  return [
    'Invalid Limina checker build preset:',
    `  config: ${toRelativePath(
      options.projectRootDir,
      options.sourceConfigPath,
    )}`,
    `  preset: ${options.selectedChecker}`,
    '  reason: --preset must select a build-capable checker preset that reaches this Limina-managed target.',
    ...presets,
  ].join('\n');
}
