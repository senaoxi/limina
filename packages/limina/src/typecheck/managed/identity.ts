import { getCheckerAdapter } from '#checkers';
import type { ResolvedCheckerConfig } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { configFileStamp } from '#utils/config-file-stamp';
import { digestFile } from '#utils/file-digest';
import { normalizeAbsolutePath } from '#utils/path';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'pathe';
import ts from 'typescript';
import { isLeafSelfPackage } from '../../core/packages/leaf-package-resolution';
import type { TypecheckTarget } from '../targets';
import type { ConfigDependencyIdentity } from './types';
import { ManagedCheckerEmitBoundaryError } from './types';

function canonicalizeRecord(value: Record<string, unknown>): unknown {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([key, entry]) => [key, canonicalize(entry)]),
  );
}

function canonicalizeNonArray(value: unknown): unknown {
  if (value === null) return value;
  return typeof value === 'object'
    ? canonicalizeRecord(value as Record<string, unknown>)
    : value;
}

function canonicalize(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map(canonicalize)
    : canonicalizeNonArray(value);
}

export function stableJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function hashValue(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

const state = {
  compilerIdentity: undefined as string | undefined,
};

function calculateCompilerIdentity(): string {
  const require = createRequire(import.meta.url);
  const implementationPath = realpathSync.native(require.resolve('typescript'));
  const stats = statSync(implementationPath);
  return hashValue({
    dev: String(stats.dev),
    hash: digestFile(implementationPath).hash,
    ino: String(stats.ino),
    path: implementationPath,
    version: ts.version,
  });
}

function getCompilerIdentity(): string {
  if (state.compilerIdentity === undefined) {
    state.compilerIdentity = calculateCompilerIdentity();
  }
  return state.compilerIdentity;
}

function createIdentityBase(
  logicalPath: string,
  stats: Stats,
): Pick<ConfigDependencyIdentity, 'canonicalPath' | 'dev' | 'ino' | 'path'> {
  return {
    canonicalPath: normalizeAbsolutePath(realpathSync.native(logicalPath)),
    dev: String(stats.dev),
    ino: String(stats.ino),
    path: logicalPath,
  };
}

function getSymlinkTargetKind(
  targetStats: Stats,
  logicalPath: string,
): 'directory' | 'file' {
  if (targetStats.isDirectory()) return 'directory';
  if (targetStats.isFile()) return 'file';
  throw new ManagedCheckerEmitBoundaryError(
    `Checker config dependency link has an unsupported target: ${logicalPath}.`,
  );
}

const stampedDigests = new Map<
  string,
  { stamp: string; content: ReturnType<typeof digestFile> }
>();

function stampedDigestFile(logicalPath: string): ReturnType<typeof digestFile> {
  const before = configFileStamp(logicalPath);
  if (before !== undefined) {
    const cached = stampedDigests.get(logicalPath);
    if (cached !== undefined && cached.stamp === before) return cached.content;
  }
  const content = digestFile(logicalPath);
  if (before !== undefined && before === configFileStamp(logicalPath)) {
    stampedDigests.set(logicalPath, { stamp: before, content });
  }
  return content;
}

function addSymlinkFileIdentity(options: {
  identity: ConfigDependencyIdentity;
  logicalPath: string;
  targetStats: Stats;
}): ConfigDependencyIdentity {
  if (!options.targetStats.isFile()) return options.identity;
  const content = stampedDigestFile(options.logicalPath);
  return {
    ...options.identity,
    targetHash: content.hash,
    targetLength: content.length,
    targetMode: Number(options.targetStats.mode) & 0o7777,
    targetNlink: Number(options.targetStats.nlink),
  };
}

function createSymlinkIdentity(options: {
  base: ReturnType<typeof createIdentityBase>;
  logicalPath: string;
}): ConfigDependencyIdentity {
  const targetStats = statSync(options.logicalPath) as Stats;
  const identity: ConfigDependencyIdentity = {
    ...options.base,
    kind: 'symlink',
    linkTarget: readlinkSync(options.logicalPath),
    targetDev: String(targetStats.dev),
    targetIno: String(targetStats.ino),
    targetKind: getSymlinkTargetKind(targetStats, options.logicalPath),
  };
  return addSymlinkFileIdentity({
    identity,
    logicalPath: options.logicalPath,
    targetStats,
  });
}

function createFileIdentity(options: {
  base: ReturnType<typeof createIdentityBase>;
  logicalPath: string;
  stats: Stats;
}): ConfigDependencyIdentity {
  const content = stampedDigestFile(options.logicalPath);
  return {
    ...options.base,
    hash: content.hash,
    kind: 'file',
    length: content.length,
    mode: Number(options.stats.mode) & 0o7777,
    nlink: Number(options.stats.nlink),
  };
}

function captureNonSymlinkIdentity(options: {
  base: ReturnType<typeof createIdentityBase>;
  logicalPath: string;
  stats: Stats;
}): ConfigDependencyIdentity {
  if (options.stats.isDirectory()) {
    return { ...options.base, kind: 'directory' };
  }
  if (options.stats.isFile()) return createFileIdentity(options);
  throw new ManagedCheckerEmitBoundaryError(
    `Checker config dependency is not a regular file: ${options.logicalPath}.`,
  );
}

export function captureConfigDependencyIdentity(
  dependencyPath: string,
): ConfigDependencyIdentity {
  const logicalPath = normalizeAbsolutePath(dependencyPath);
  const stats = lstatSync(logicalPath) as Stats;
  const base = createIdentityBase(logicalPath, stats);
  return stats.isSymbolicLink()
    ? createSymlinkIdentity({ base, logicalPath })
    : captureNonSymlinkIdentity({ base, logicalPath, stats });
}

function getErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  return 'code' in error ? String(error.code) : undefined;
}

function isPackageResolutionMiss(error: unknown): boolean {
  const code = getErrorCode(error);
  return new Set(['ERR_PACKAGE_PATH_NOT_EXPORTED', 'MODULE_NOT_FOUND']).has(
    code ?? '',
  );
}

function resolveCheckerPackageManifest(options: {
  packageName: string;
  projectRootDir: string;
}): string | undefined {
  if (
    isLeafSelfPackage({
      packageName: options.packageName,
      packageRootDir: options.projectRootDir,
    })
  ) {
    return normalizeAbsolutePath(
      path.join(options.projectRootDir, 'package.json'),
    );
  }
  const requireFromProject = createRequire(
    path.join(options.projectRootDir, 'package.json'),
  );
  try {
    return normalizeAbsolutePath(
      requireFromProject.resolve(`${options.packageName}/package.json`),
    );
  } catch (error) {
    if (isPackageResolutionMiss(error)) return undefined;
    throw error;
  }
}

function getPackageIdentity(options: {
  packageName: string;
  projectRootDir: string;
}): unknown {
  const manifestPath = resolveCheckerPackageManifest(options);
  if (manifestPath === undefined) {
    return {
      packageName: options.packageName,
      resolution: 'externally-resolved',
    };
  }
  return {
    identity: captureConfigDependencyIdentity(manifestPath),
    packageName: options.packageName,
  };
}

function getCommandPath(options: {
  projectRootDir: string;
  target: TypecheckTarget;
}): string {
  const commandPath = path.isAbsolute(options.target.command)
    ? options.target.command
    : path.join(
        options.projectRootDir,
        'node_modules',
        '.bin',
        options.target.command,
      );
  return normalizeAbsolutePath(commandPath);
}

function isMissingPathError(error: unknown): boolean {
  return getErrorCode(error) === 'ENOENT';
}

function getCommandIdentity(options: {
  projectRootDir: string;
  target: TypecheckTarget;
}): unknown {
  try {
    return captureConfigDependencyIdentity(getCommandPath(options));
  } catch (error) {
    if (isMissingPathError(error)) {
      return { command: options.target.command, resolution: 'path-search' };
    }
    throw error;
  }
}

export function getCheckerImplementationFingerprint(options: {
  checker: Pick<ResolvedCheckerConfig, 'name'>;
  projectRootDir: string;
  target: TypecheckTarget;
}): string {
  const packageNames = implementationPackages(options);
  const root = options.target.dependencyRootDir ?? options.projectRootDir;
  return hashValue({
    commandIdentity: getCommandIdentity({ ...options, projectRootDir: root }),
    interpreterEntryIdentity:
      options.target.command === process.execPath &&
      path.isAbsolute(options.target.args[0] ?? '')
        ? captureConfigDependencyIdentity(options.target.args[0]!)
        : undefined,
    packageIdentities: packageNames.map((packageName) =>
      getPackageIdentity({
        packageName,
        projectRootDir: root,
      }),
    ),
    preset: options.checker.name,
    projectionCompiler: getCompilerIdentity(),
    projectionCompilerVersion: ts.version,
  });
}

function implementationPackages(
  options: Parameters<typeof getCheckerImplementationFingerprint>[0],
): readonly string[] {
  return options.target.checkerFamily === undefined
    ? buildImplementationPackages(options.checker)
    : frameworkImplementationPackages(options.target);
}
function buildImplementationPackages(
  checker: Pick<ResolvedCheckerConfig, 'name'>,
): readonly string[] {
  const adapter = getCheckerAdapter(checker.name);
  if (adapter === null)
    throw new ManagedCheckerEmitBoundaryError(
      `Unable to identify checker implementation for ${checker.name}.`,
    );
  return [
    ...adapter.dependencies.externalCheckerPackages,
    ...adapter.dependencies.liminaRuntimePackages,
  ];
}
function frameworkImplementationPackages(
  target: TypecheckTarget,
): readonly string[] {
  if (target.dependencyRequirements === undefined)
    throw new ManagedCheckerEmitBoundaryError(
      'Framework Checker requirements are unavailable.',
    );
  return target.dependencyRequirements.map(
    (requirement) => requirement.packageName,
  );
}
