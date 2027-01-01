import {
  liveConfigFileStamp,
  readStampedConfig,
} from '#utils/config-file-stamp';
import { normalizeAbsolutePath } from '#utils/path';
import { isPlainRecord } from '#utils/values';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { LiminaDependencyError } from '../dependency-contract';
import type {
  AstroSemanticToolchainPaths,
  AstroSemanticVersionTuple,
} from './astro-semantic-types';

interface PackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  name?: string;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  version?: string;
}

const dependencyFields = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

export function formatAstroToolchainError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MAX_CACHED_VERSIONS = 256;
const versionCache = new Map<
  string,
  { readonly stamp: string; readonly version: string }
>();

const MAX_CACHED_CHECK_PATHS = 64;
const MAX_CACHED_LEAF_PATHS = 256;
interface CachedCheckPaths {
  readonly stamps: readonly (readonly [string, string])[];
  readonly paths: Omit<
    AstroSemanticToolchainPaths & { kitTypeScript: string },
    'astro' | 'check' | 'leafTypeScript'
  >;
}
interface CachedLeafPaths {
  readonly leafManifestStamp: string | undefined;
  readonly nodeModulesLinks: readonly (readonly [string, string | undefined])[];
  readonly resolvedStamps: readonly (readonly [string, string])[];
  readonly paths: Pick<
    AstroSemanticToolchainPaths,
    'astro' | 'check' | 'leafTypeScript'
  >;
}
const checkTransitivePathsCache = new Map<string, CachedCheckPaths>();
const leafPathsCache = new Map<string, CachedLeafPaths>();
const resolvedEntryManifestCache = new Map<
  string,
  { readonly manifestPath: string; readonly stamp: string }
>();

function safeRealPath(filePath: string): string | undefined {
  try {
    return normalizeAbsolutePath(realpathSync(filePath));
  } catch {
    return undefined;
  }
}

function collectLeafNodeModulesLinks(
  packageRootDirectory: string,
): (readonly [string, string | undefined])[] {
  return ['astro', '@astrojs/check', 'typescript'].map((packageName) => {
    const linkPath = path.join(
      packageRootDirectory,
      'node_modules',
      ...packageName.split('/'),
    );
    return [linkPath, safeRealPath(linkPath)] as const;
  });
}

function areLeafNodeModulesLinksCurrent(
  links: readonly (readonly [string, string | undefined])[],
): boolean {
  for (const [linkPath, expected] of links) {
    if (safeRealPath(linkPath) !== expected) return false;
  }
  return true;
}

function areAllStampsMatching(
  stamps: readonly (readonly [string, string])[],
): boolean {
  for (const [filePath, expected] of stamps) {
    const current = liveConfigFileStamp(filePath);
    if (current === undefined || current !== expected) return false;
  }
  return true;
}

function collectManifestStamps(
  filePaths: readonly (string | undefined)[],
): (readonly [string, string])[] | undefined {
  const unique = [
    ...new Set(
      filePaths.filter((value): value is string => value !== undefined),
    ),
  ];
  const stamps: (readonly [string, string])[] = [];
  for (const filePath of unique) {
    const stamp = liveConfigFileStamp(filePath);
    if (stamp === undefined) return undefined;
    stamps.push([filePath, stamp]);
  }
  return stamps;
}

function readManifest(manifestPath: string): PackageManifest {
  const value = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
  if (!isPlainRecord(value)) {
    throw new TypeError(`Package manifest ${manifestPath} is not an object.`);
  }
  return value as PackageManifest;
}

function readVersion(manifestPath: string): string {
  const stamp = liveConfigFileStamp(manifestPath);
  if (stamp !== undefined) {
    const cached = versionCache.get(manifestPath);
    if (cached !== undefined && cached.stamp === stamp) {
      return cached.version;
    }
  }
  const version = readManifest(manifestPath).version;
  if (typeof version !== 'string') {
    throw new TypeError(
      `Package manifest ${manifestPath} does not expose a string version.`,
    );
  }
  if (stamp !== undefined) {
    if (versionCache.size >= MAX_CACHED_VERSIONS) {
      const oldest = versionCache.keys().next().value;
      if (oldest !== undefined) versionCache.delete(oldest);
    }
    versionCache.set(manifestPath, { stamp, version });
  }
  return version;
}

function createManifestScopeIdentity(
  manifestPath: string,
  manifest = readManifest(manifestPath),
): string {
  return JSON.stringify({
    name: manifest.name ?? '<anonymous>',
    version: manifest.version,
  });
}

export function createAstroLeafScopeIdentity(
  packageRootDirectory: string,
  manifest?: PackageManifest,
): string {
  try {
    return createManifestScopeIdentity(
      path.join(packageRootDirectory, 'package.json'),
      manifest,
    );
  } catch {
    return JSON.stringify({
      kind: 'leaf',
      name: path.basename(packageRootDirectory),
    });
  }
}

function isDeclaresDependency(
  manifest: PackageManifest,
  packageName: string,
): boolean {
  return dependencyFields.some((field) =>
    Object.hasOwn(manifest[field] ?? {}, packageName),
  );
}

function isMatchingManifest(
  manifestPath: string,
  packageName: string,
): boolean {
  try {
    return readManifest(manifestPath).name === packageName;
  } catch {
    return false;
  }
}

function findManifestForResolvedEntry(options: {
  packageName: string;
  resolvedEntryPath: string;
}): string | null {
  const cacheKey = `${options.packageName}\0${options.resolvedEntryPath}`;
  const cached = resolvedEntryManifestCache.get(cacheKey);
  if (
    cached !== undefined &&
    liveConfigFileStamp(cached.manifestPath) === cached.stamp
  ) {
    return cached.manifestPath;
  }
  let previousDirectory = '';
  let directory = path.dirname(options.resolvedEntryPath);
  while (directory !== previousDirectory) {
    const manifestPath = path.join(directory, 'package.json');
    if (isMatchingManifest(manifestPath, options.packageName)) {
      const normalized = normalizeAbsolutePath(manifestPath);
      const stamp = liveConfigFileStamp(normalized);
      if (stamp !== undefined) {
        if (resolvedEntryManifestCache.size >= MAX_CACHED_VERSIONS) {
          const oldest = resolvedEntryManifestCache.keys().next().value;
          if (oldest !== undefined) resolvedEntryManifestCache.delete(oldest);
        }
        resolvedEntryManifestCache.set(cacheKey, {
          manifestPath: normalized,
          stamp,
        });
      }
      return normalized;
    }
    previousDirectory = directory;
    directory = path.dirname(directory);
  }
  return null;
}

function resolvePackageManifestWithOwnerRequire(options: {
  ownerRequire: NodeRequire;
  packageName: string;
}): string {
  try {
    return normalizeAbsolutePath(
      options.ownerRequire.resolve(`${options.packageName}/package.json`),
    );
  } catch {
    const resolvedEntryPath = options.ownerRequire.resolve(options.packageName);
    const manifestPath = findManifestForResolvedEntry({
      packageName: options.packageName,
      resolvedEntryPath,
    });
    if (manifestPath !== null) return manifestPath;
    throw new TypeError(
      `Resolved ${options.packageName} entry ${resolvedEntryPath} has no matching package manifest ancestor.`,
    );
  }
}

interface PackageOwner {
  ownerManifestPath: string;
  ownerManifest: PackageManifest;
  ownerRequire: NodeRequire;
  ownerScope: string;
}

function packageOwner(
  ownerManifestPath: string,
  manifest?: PackageManifest,
  ownerScope = path.dirname(ownerManifestPath),
): PackageOwner {
  let snapshot: { value: PackageManifest; configStamp?: string } | undefined;
  let cachedRequire: NodeRequire | undefined;
  return {
    ownerManifestPath,
    ownerScope,
    get ownerRequire() {
      cachedRequire ??= createRequire(ownerManifestPath);
      return cachedRequire;
    },
    get ownerManifest() {
      if (manifest !== undefined) return manifest;
      // A resolver hook can rewrite an owner's declarations between lookups.
      const stamp = liveConfigFileStamp(ownerManifestPath);
      if (stamp !== undefined && snapshot?.configStamp === stamp)
        return snapshot.value;
      snapshot = readStampedConfig(
        ownerManifestPath,
        () => readManifest(ownerManifestPath),
        stamp,
      );
      return snapshot.value;
    },
  };
}

function createMissingPackageError(
  options: PackageOwner & {
    packageName: string;
    reason: string;
  },
): LiminaDependencyError {
  return new LiminaDependencyError({
    failureKind: 'missing',
    message: [
      'Missing Astro semantic toolchain dependency:',
      `  package: ${options.packageName}`,
      `  owner scope: ${options.ownerScope}`,
      `  owner manifest: ${options.ownerManifestPath}`,
      `  reason: ${options.reason}`,
      '  fix: install the supported Astro/check toolchain in the owning leaf package.',
    ].join('\n'),
    ownership:
      options.packageName === 'astro' ||
      options.packageName === '@astrojs/check'
        ? 'external-checker'
        : 'checker-toolchain',
    packageName: options.packageName,
    scope: createManifestScopeIdentity(
      options.ownerManifestPath,
      options.ownerManifest,
    ),
  });
}

function resolveOwnedPackageManifest(
  owner: PackageOwner,
  packageName: string,
): string {
  const { ownerManifest, ownerManifestPath } = owner;
  if (ownerManifest.name === packageName) {
    return normalizeAbsolutePath(ownerManifestPath);
  }
  if (!isDeclaresDependency(ownerManifest, packageName)) {
    throw createMissingPackageError({
      ...owner,
      packageName,
      reason: `${packageName} is not declared by the owner scope; workspace-root fallback is not permitted.`,
    });
  }
  try {
    return resolvePackageManifestWithOwnerRequire({
      ownerRequire: owner.ownerRequire,
      packageName,
    });
  } catch (error) {
    throw createMissingPackageError({
      ...owner,
      packageName,
      reason: formatAstroToolchainError(error),
    });
  }
}

function resolveLanguageServerTransformPaths(
  owner: PackageOwner,
): Pick<AstroSemanticToolchainPaths, 'astro2tsx' | 'compiler'> {
  const hasAstro2TsxDependency = isDeclaresDependency(
    owner.ownerManifest,
    '@astrojs/astro2tsx',
  );
  const hasCompilerDependency = isDeclaresDependency(
    owner.ownerManifest,
    '@astrojs/compiler',
  );
  if (!hasAstro2TsxDependency && !hasCompilerDependency) {
    throw createMissingPackageError({
      ...owner,
      packageName: '@astrojs/astro2tsx',
      reason:
        'neither @astrojs/astro2tsx nor @astrojs/compiler is declared by the owner scope; workspace-root fallback is not permitted.',
    });
  }
  return {
    ...(hasAstro2TsxDependency && {
      astro2tsx: resolveOwnedPackageManifest(owner, '@astrojs/astro2tsx'),
    }),
    ...(hasCompilerDependency && {
      compiler: resolveOwnedPackageManifest(owner, '@astrojs/compiler'),
    }),
  };
}

function resolveTransitiveCheckPaths(
  checkManifestPath: string,
): CachedCheckPaths['paths'] {
  const cached = checkTransitivePathsCache.get(checkManifestPath);
  if (cached !== undefined && areAllStampsMatching(cached.stamps)) {
    return cached.paths;
  }
  const checker = packageOwner(checkManifestPath);
  const languageServer = resolveOwnedPackageManifest(
    checker,
    '@astrojs/language-server',
  );
  const typeScript = resolveOwnedPackageManifest(checker, 'typescript');
  const server = packageOwner(languageServer);
  const transformPaths = resolveLanguageServerTransformPaths(server);
  const languageCore = resolveOwnedPackageManifest(
    server,
    '@volar/language-core',
  );
  const volarKit = resolveOwnedPackageManifest(server, '@volar/kit');
  const vscodeUri = resolveOwnedPackageManifest(server, 'vscode-uri');
  const kit = packageOwner(volarKit);
  const volarTypeScript = resolveOwnedPackageManifest(kit, '@volar/typescript');
  const kitTypeScript = resolveOwnedPackageManifest(kit, 'typescript');
  const paths: CachedCheckPaths['paths'] = {
    ...transformPaths,
    languageCore,
    languageServer,
    kitTypeScript,
    typeScript,
    volarKit,
    volarTypeScript,
    vscodeUri,
  };
  const stamps = collectManifestStamps([
    checkManifestPath,
    languageServer,
    typeScript,
    transformPaths.astro2tsx,
    transformPaths.compiler,
    languageCore,
    volarKit,
    vscodeUri,
    volarTypeScript,
    kitTypeScript,
  ]);
  if (stamps !== undefined) {
    if (checkTransitivePathsCache.size >= MAX_CACHED_CHECK_PATHS) {
      const oldest = checkTransitivePathsCache.keys().next().value;
      if (oldest !== undefined) checkTransitivePathsCache.delete(oldest);
    }
    checkTransitivePathsCache.set(checkManifestPath, { stamps, paths });
  }
  return paths;
}

function isLeafManifestDeclaringAstroToolchain(
  manifest: PackageManifest,
  leafManifestPath: string,
  cachedPaths: CachedLeafPaths['paths'],
): boolean {
  const isSelfHostedAstro = manifest.name === 'astro';
  const isExpectedSelfHosted =
    cachedPaths.astro === normalizeAbsolutePath(leafManifestPath);
  return (
    isSelfHostedAstro === isExpectedSelfHosted &&
    (isSelfHostedAstro || isDeclaresDependency(manifest, 'astro')) &&
    isDeclaresDependency(manifest, '@astrojs/check') &&
    isDeclaresDependency(manifest, 'typescript')
  );
}

export function resolveAstroSemanticToolchainPaths(
  packageRootDirectory: string,
  manifest?: PackageManifest,
): AstroSemanticToolchainPaths & { kitTypeScript: string } {
  const normalizedRoot = normalizeAbsolutePath(packageRootDirectory);
  const leafManifestPath = normalizeAbsolutePath(
    path.join(packageRootDirectory, 'package.json'),
  );
  const cachedLeaf = leafPathsCache.get(normalizedRoot);
  if (cachedLeaf !== undefined) {
    const isManifestValid =
      manifest === undefined
        ? cachedLeaf.leafManifestStamp !== undefined &&
          liveConfigFileStamp(leafManifestPath) === cachedLeaf.leafManifestStamp
        : isLeafManifestDeclaringAstroToolchain(
            manifest,
            leafManifestPath,
            cachedLeaf.paths,
          );
    if (
      isManifestValid &&
      areLeafNodeModulesLinksCurrent(cachedLeaf.nodeModulesLinks) &&
      areAllStampsMatching(cachedLeaf.resolvedStamps)
    ) {
      const transitive = resolveTransitiveCheckPaths(cachedLeaf.paths.check);
      return {
        ...cachedLeaf.paths,
        ...transitive,
      };
    }
  }
  const leaf = packageOwner(leafManifestPath, manifest, packageRootDirectory);
  const astro = resolveOwnedPackageManifest(leaf, 'astro');
  const check = resolveOwnedPackageManifest(leaf, '@astrojs/check');
  const leafTypeScript = resolveOwnedPackageManifest(leaf, 'typescript');
  const resolvedStamps = collectManifestStamps([astro, check, leafTypeScript]);
  const leafManifestStamp = liveConfigFileStamp(leafManifestPath);
  if (resolvedStamps !== undefined) {
    const nodeModulesLinks = collectLeafNodeModulesLinks(packageRootDirectory);
    // Only cache when all resolved packages are directly anchored in the leaf
    // (or self-hosted) so an ancestor node_modules change cannot go unnoticed.
    const isAnchoredInLeaf = nodeModulesLinks.every(
      ([linkPath, realDirectory]) => {
        const packageName = path.basename(linkPath);
        return (
          (packageName === 'astro' && astro === leafManifestPath) ||
          realDirectory !== undefined
        );
      },
    );
    if (isAnchoredInLeaf) {
      if (leafPathsCache.size >= MAX_CACHED_LEAF_PATHS) {
        const oldest = leafPathsCache.keys().next().value;
        if (oldest !== undefined) leafPathsCache.delete(oldest);
      }
      leafPathsCache.set(normalizedRoot, {
        leafManifestStamp,
        nodeModulesLinks,
        resolvedStamps,
        paths: { astro, check, leafTypeScript },
      });
    }
  }
  const transitive = resolveTransitiveCheckPaths(check);
  return {
    astro,
    check,
    leafTypeScript,
    ...transitive,
  };
}

export function readAstroSemanticVersionTuple(
  paths: AstroSemanticToolchainPaths & { kitTypeScript: string },
): AstroSemanticVersionTuple & { kitTypeScript: string } {
  return {
    astro: readVersion(paths.astro),
    ...(paths.astro2tsx !== undefined && {
      astro2tsx: readVersion(paths.astro2tsx),
    }),
    check: readVersion(paths.check),
    ...(paths.compiler !== undefined && {
      compiler: readVersion(paths.compiler),
    }),
    languageCore: readVersion(paths.languageCore),
    languageServer: readVersion(paths.languageServer),
    kitTypeScript: readVersion(paths.kitTypeScript),
    leafTypeScript: readVersion(paths.leafTypeScript),
    typeScript: readVersion(paths.typeScript),
    volarKit: readVersion(paths.volarKit),
    volarTypeScript: readVersion(paths.volarTypeScript),
  };
}
