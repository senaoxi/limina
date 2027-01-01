import type { PackageManifest } from '#core/workspace/actions';
import { liveConfigFileStamp } from '#utils/config-file-stamp';
import { normalizeAbsolutePath } from '#utils/path';
import { notifyToolchainResolved } from '#utils/toolchain-observation';
import {
  externalCheckerDependencyContracts,
  LiminaDependencyError,
} from '../dependency-contract';
import {
  formatAstroSemanticVersionTuple,
  resolveAstroSemanticAdapter,
} from './astro-semantic-compatibility';
import {
  createAstroLeafScopeIdentity,
  formatAstroToolchainError,
  readAstroSemanticVersionTuple,
  resolveAstroSemanticToolchainPaths,
} from './astro-semantic-discovery';
import { loadAstroSemanticRuntime } from './astro-semantic-runtime';
import type {
  AstroSemanticVersionTuple,
  LoadedAstroSemanticToolchain,
} from './astro-semantic-types';

export { resolveAstroSemanticAdapter } from './astro-semantic-compatibility';

const ASTRO_SEMANTIC_SHAPE_IDENTITY = 'astro-7-check-0.9-shape-v2';
const MAX_CACHED_ASTRO_TOOLCHAINS = 64;

interface CachedAstroToolchain {
  readonly stamps: readonly (readonly [string, string])[];
  readonly toolchain: LoadedAstroSemanticToolchain;
}

const astroToolchainCache = new Map<string, CachedAstroToolchain>();

function collectResolvedStamps(
  files: readonly string[],
): (readonly [string, string])[] | undefined {
  const stamps: (readonly [string, string])[] = [];
  const uniqueFiles = new Set(files);
  for (const file of uniqueFiles) {
    const stamp = liveConfigFileStamp(file);
    if (stamp === undefined) return undefined;
    stamps.push([file, stamp]);
  }
  return stamps;
}

function areStampsCurrent(
  stamps: readonly (readonly [string, string])[],
): boolean {
  for (const [file, expected] of stamps) {
    const current = liveConfigFileStamp(file);
    if (current === undefined || current !== expected) return false;
  }
  return true;
}

function cloneAstroToolchain(
  toolchain: LoadedAstroSemanticToolchain,
): LoadedAstroSemanticToolchain {
  return {
    ...toolchain,
    runtimeModules: [...toolchain.runtimeModules],
  };
}

function createUnsupportedToolchainError(options: {
  ownerIdentity: string;
  packageRootDir: string;
  reason: string;
  versions?: AstroSemanticVersionTuple;
}): LiminaDependencyError {
  const version =
    options.versions === undefined
      ? ASTRO_SEMANTIC_SHAPE_IDENTITY
      : `${formatAstroSemanticVersionTuple(options.versions)}; ${ASTRO_SEMANTIC_SHAPE_IDENTITY}`;
  return new LiminaDependencyError({
    failureKind: 'unsupported',
    message: [
      'Unsupported Astro semantic toolchain:',
      `  leaf package scope: ${options.packageRootDir}`,
      `  reason: ${options.reason}`,
      `  fix: install a supported Astro 7 and @astrojs/check ${externalCheckerDependencyContracts['@astrojs/check'].supportedRange} toolchain in this leaf.`,
    ].join('\n'),
    ownership: 'checker-toolchain',
    packageName: '@astrojs/check',
    scope: options.ownerIdentity,
    version,
  });
}

function assertSupportedTuple(options: {
  packageRootDir: string;
  versions: AstroSemanticVersionTuple;
  manifest?: PackageManifest;
}): void {
  const adapter = resolveAstroSemanticAdapter(options.versions);
  if (adapter.kind === 'supported') return;
  throw createUnsupportedToolchainError({
    ...options,
    ownerIdentity: createAstroLeafScopeIdentity(
      options.packageRootDir,
      options.manifest,
    ),
    reason: adapter.reason,
  });
}

export function resolveAstroSemanticToolchain(
  packageRootDirectory: string,
  manifest?: PackageManifest,
): LoadedAstroSemanticToolchain {
  let versions: LoadedAstroSemanticToolchain['versions'] | undefined;
  try {
    const normalizedRoot = normalizeAbsolutePath(packageRootDirectory);
    const paths = resolveAstroSemanticToolchainPaths(normalizedRoot, manifest);
    const resolvedFiles = Object.values(paths).filter(
      (value): value is string => value !== undefined,
    );
    notifyToolchainResolved({
      packageNames: ['astro', '@astrojs/check', 'typescript'],
      resolvedFiles,
      scopeDir: normalizedRoot,
    });
    const cacheKey = JSON.stringify([
      paths.astro,
      paths.astro2tsx ?? null,
      paths.check,
      paths.compiler ?? null,
      paths.languageCore,
      paths.languageServer,
      paths.kitTypeScript,
      paths.leafTypeScript,
      paths.typeScript,
      paths.volarKit,
      paths.volarTypeScript,
      paths.vscodeUri,
    ]);
    const cached = astroToolchainCache.get(cacheKey);
    if (cached !== undefined && areStampsCurrent(cached.stamps)) {
      return cloneAstroToolchain(cached.toolchain);
    }
    versions = readAstroSemanticVersionTuple(paths);
    assertSupportedTuple({
      packageRootDir: normalizedRoot,
      versions,
      manifest,
    });
    const loaded = loadAstroSemanticRuntime({ paths, versions });
    const stamps = collectResolvedStamps(resolvedFiles);
    if (stamps !== undefined) {
      if (astroToolchainCache.size >= MAX_CACHED_ASTRO_TOOLCHAINS) {
        const oldest = astroToolchainCache.keys().next().value;
        if (oldest !== undefined) astroToolchainCache.delete(oldest);
      }
      astroToolchainCache.set(cacheKey, { stamps, toolchain: loaded });
    }
    return cloneAstroToolchain(loaded);
  } catch (error) {
    if (error instanceof LiminaDependencyError) throw error;
    throw createUnsupportedToolchainError({
      ownerIdentity: createAstroLeafScopeIdentity(
        packageRootDirectory,
        manifest,
      ),
      packageRootDir: normalizeAbsolutePath(packageRootDirectory),
      reason: formatAstroToolchainError(error),
      versions,
    });
  }
}
