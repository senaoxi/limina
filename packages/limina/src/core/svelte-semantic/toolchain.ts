import { liveConfigFileStamp } from '#utils/config-file-stamp';
import { normalizeAbsolutePath } from '#utils/path';
import { notifyToolchainResolved } from '#utils/toolchain-observation';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { svelte2tsx } from 'svelte2tsx';
import type ts from 'typescript';
import {
  isSupportedDependencyVersion,
  readResolvedPackageVersion,
} from '../../dependency-contract';
import { isResolvedFromLeafInstalledPackage } from '../packages/leaf-package-resolution';
import {
  createMissingCompilerError,
  createMissingTransformError,
  createMissingTypeScriptError,
  createUnsupportedTransformError,
  createUnsupportedTypeScriptError,
  svelte2tsxContract,
  typeScriptContract,
} from './toolchain-errors';

type SvelteTransform = typeof svelte2tsx;

interface Svelte2TsxModule {
  svelte2tsx?: unknown;
}

export interface SvelteCompiler {
  VERSION?: string;
  parse(source: string, options?: Record<string, unknown>): unknown;
}

export interface SvelteSemanticToolchain {
  compiler: SvelteCompiler;
  compilerPath: string;
  compilerVersion: string;
  transform: SvelteTransform;
  transformPath: string;
  transformVersion: string;
  tsModule: typeof ts;
  typeScriptPath: string;
  typeScriptVersion: string;
}

function hasErrorCode(error: unknown): error is { code: unknown } {
  return error !== null && typeof error === 'object' && 'code' in error;
}

function isModuleNotFoundError(error: unknown): boolean {
  return hasErrorCode(error) && error.code === 'MODULE_NOT_FOUND';
}

function resolvePackageSpecifier(options: {
  missingError: () => Error;
  requireFromLeaf: ReturnType<typeof createRequire>;
  specifier: string;
}): string {
  try {
    return normalizeAbsolutePath(
      options.requireFromLeaf.resolve(options.specifier),
    );
  } catch (error) {
    if (isModuleNotFoundError(error)) throw options.missingError();
    throw error;
  }
}

function requireLeafInstalledPackage(options: {
  missingError: () => Error;
  packageName: string;
  packageRootDir: string;
  resolvedPath: string;
}): string {
  if (
    !isResolvedFromLeafInstalledPackage({
      packageName: options.packageName,
      packageRootDir: options.packageRootDir,
      resolvedPath: options.resolvedPath,
    })
  ) {
    throw options.missingError();
  }
  return options.resolvedPath;
}

function resolveLeafPackageEntry(options: {
  missingError: () => Error;
  packageName: string;
  packageRootDir: string;
  requireFromLeaf: ReturnType<typeof createRequire>;
  specifier: string;
}): string {
  return requireLeafInstalledPackage({
    ...options,
    resolvedPath: resolvePackageSpecifier(options),
  });
}

function getCompilerVersion(options: {
  compiler: SvelteCompiler;
  compilerPath: string;
}): string {
  return (
    readResolvedPackageVersion({
      packageName: 'svelte',
      resolvedPath: options.compilerPath,
    }) ??
    options.compiler.VERSION ??
    'unknown'
  );
}

function requireTransform(
  requireFromLeaf: ReturnType<typeof createRequire>,
  transformPath: string,
): SvelteTransform {
  const module = requireFromLeaf(transformPath) as Svelte2TsxModule;
  if (typeof module.svelte2tsx === 'function') {
    return module.svelte2tsx as SvelteTransform;
  }
  throw new TypeError(
    `The installed svelte2tsx entry does not export a svelte2tsx function: ${transformPath}`,
  );
}

const MAX_CACHED_SVELTE_TOOLCHAINS = 64;
const MAX_CACHED_SVELTE_LEAVES = 256;

interface CachedSvelteTuple {
  readonly stamps: readonly (readonly [string, string])[];
  readonly toolchain: SvelteSemanticToolchain;
}

interface CachedSvelteLeaf {
  readonly leafPackageRealDirs: readonly (readonly [string, string])[];
  readonly tupleKey: string;
}

const svelteTupleCache = new Map<string, CachedSvelteTuple>();
const svelteLeafCache = new Map<string, CachedSvelteLeaf>();

function safeRealPath(filePath: string): string | undefined {
  try {
    return normalizeAbsolutePath(realpathSync(filePath));
  } catch {
    return undefined;
  }
}

function collectSvelteStamps(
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

function areSvelteStampsCurrent(
  stamps: readonly (readonly [string, string])[],
): boolean {
  for (const [file, expected] of stamps) {
    const current = liveConfigFileStamp(file);
    if (current === undefined || current !== expected) return false;
  }
  return true;
}

function areLeafRealDirectoriesCurrent(
  entries: readonly (readonly [string, string])[],
): boolean {
  for (const [linkPath, expectedRealDirectory] of entries) {
    if (safeRealPath(linkPath) !== expectedRealDirectory) return false;
  }
  return true;
}

export function resolveSvelteSemanticToolchain(
  packageRootDirectory: string,
): SvelteSemanticToolchain {
  const normalizedRoot = normalizeAbsolutePath(packageRootDirectory);
  const cachedLeaf = svelteLeafCache.get(normalizedRoot);
  if (
    cachedLeaf !== undefined &&
    areLeafRealDirectoriesCurrent(cachedLeaf.leafPackageRealDirs)
  ) {
    const cachedTuple = svelteTupleCache.get(cachedLeaf.tupleKey);
    if (
      cachedTuple !== undefined &&
      areSvelteStampsCurrent(cachedTuple.stamps)
    ) {
      const { toolchain } = cachedTuple;
      notifyToolchainResolved({
        packageNames: ['svelte', 'svelte2tsx', 'svelte-check', 'typescript'],
        resolvedFiles: [
          toolchain.compilerPath,
          toolchain.transformPath,
          toolchain.typeScriptPath,
        ],
        scopeDir: packageRootDirectory,
      });
      return { ...toolchain };
    }
  }
  const requireFromLeaf = createRequire(
    path.join(packageRootDirectory, 'package.json'),
  );
  const compilerPath = resolveLeafPackageEntry({
    missingError: () => createMissingCompilerError(packageRootDirectory),
    packageName: 'svelte',
    packageRootDir: packageRootDirectory,
    requireFromLeaf,
    specifier: 'svelte/compiler',
  });
  const transformPath = resolveLeafPackageEntry({
    missingError: () => createMissingTransformError(packageRootDirectory),
    packageName: svelte2tsxContract.packageName,
    packageRootDir: packageRootDirectory,
    requireFromLeaf,
    specifier: svelte2tsxContract.packageName,
  });
  const typeScriptPath = resolveLeafPackageEntry({
    missingError: () => createMissingTypeScriptError(packageRootDirectory),
    packageName: 'typescript',
    packageRootDir: packageRootDirectory,
    requireFromLeaf,
    specifier: 'typescript',
  });
  const tupleKey = JSON.stringify([
    compilerPath,
    transformPath,
    typeScriptPath,
  ]);
  const leafLinks: (readonly [string, string])[] | null = (() => {
    const pairs: (readonly [string, string])[] = [];
    for (const packageName of ['svelte', 'svelte2tsx', 'typescript']) {
      const linkPath = path.join(
        packageRootDirectory,
        'node_modules',
        packageName,
      );
      const realDirectory = safeRealPath(linkPath);
      if (realDirectory === undefined) return null;
      pairs.push([linkPath, realDirectory]);
    }
    return pairs;
  })();
  const cachedTuple = svelteTupleCache.get(tupleKey);
  if (cachedTuple !== undefined && areSvelteStampsCurrent(cachedTuple.stamps)) {
    if (leafLinks !== null) {
      if (svelteLeafCache.size >= MAX_CACHED_SVELTE_LEAVES) {
        const oldest = svelteLeafCache.keys().next().value;
        if (oldest !== undefined) svelteLeafCache.delete(oldest);
      }
      svelteLeafCache.set(normalizedRoot, {
        leafPackageRealDirs: leafLinks,
        tupleKey,
      });
    }
    const { toolchain } = cachedTuple;
    notifyToolchainResolved({
      packageNames: ['svelte', 'svelte2tsx', 'svelte-check', 'typescript'],
      resolvedFiles: [
        toolchain.compilerPath,
        toolchain.transformPath,
        toolchain.typeScriptPath,
      ],
      scopeDir: packageRootDirectory,
    });
    return { ...toolchain };
  }
  const compiler = requireFromLeaf(compilerPath) as SvelteCompiler;
  const transformVersion = readResolvedPackageVersion({
    packageName: svelte2tsxContract.packageName,
    resolvedPath: transformPath,
  });
  if (
    transformVersion === undefined ||
    !isSupportedDependencyVersion({
      contract: svelte2tsxContract,
      version: transformVersion,
    })
  ) {
    throw createUnsupportedTransformError({
      packageRootDir: packageRootDirectory,
      version: transformVersion,
    });
  }
  const transform = requireTransform(requireFromLeaf, transformPath);
  const typeScriptVersion = readResolvedPackageVersion({
    packageName: 'typescript',
    resolvedPath: typeScriptPath,
  });
  if (
    typeScriptVersion === undefined ||
    !isSupportedDependencyVersion({
      contract: typeScriptContract,
      version: typeScriptVersion,
    })
  ) {
    throw createUnsupportedTypeScriptError({
      packageRootDir: packageRootDirectory,
      version: typeScriptVersion,
    });
  }
  const tsModule = requireFromLeaf(typeScriptPath) as typeof ts;
  notifyToolchainResolved({
    packageNames: ['svelte', 'svelte2tsx', 'svelte-check', 'typescript'],
    resolvedFiles: [compilerPath, transformPath, typeScriptPath],
    scopeDir: packageRootDirectory,
  });
  const toolchain: SvelteSemanticToolchain = {
    compiler,
    compilerPath,
    compilerVersion: getCompilerVersion({ compiler, compilerPath }),
    transform,
    transformPath,
    transformVersion,
    tsModule,
    typeScriptPath,
    typeScriptVersion,
  };
  const manifestPaths =
    leafLinks?.map(([, realDirectory]) =>
      path.join(realDirectory, 'package.json'),
    ) ?? [];
  const stamps = collectSvelteStamps([
    compilerPath,
    transformPath,
    typeScriptPath,
    ...manifestPaths,
  ]);
  if (stamps !== undefined) {
    if (svelteTupleCache.size >= MAX_CACHED_SVELTE_TOOLCHAINS) {
      const oldest = svelteTupleCache.keys().next().value;
      if (oldest !== undefined) svelteTupleCache.delete(oldest);
    }
    svelteTupleCache.set(tupleKey, { stamps, toolchain });
    if (leafLinks !== null) {
      if (svelteLeafCache.size >= MAX_CACHED_SVELTE_LEAVES) {
        const oldest = svelteLeafCache.keys().next().value;
        if (oldest !== undefined) svelteLeafCache.delete(oldest);
      }
      svelteLeafCache.set(normalizedRoot, {
        leafPackageRealDirs: leafLinks,
        tupleKey,
      });
    }
  }
  return { ...toolchain };
}
