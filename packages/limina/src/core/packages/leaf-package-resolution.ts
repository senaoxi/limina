import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

function resolveRealPath(filePath: string): string | null {
  try {
    return realpathSync(filePath);
  } catch {
    return null;
  }
}

function readLeafManifestName(packageRootDirectory: string): string | null {
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(packageRootDirectory, 'package.json'), 'utf8'),
    ) as unknown;
    return parsed !== null &&
      typeof parsed === 'object' &&
      'name' in parsed &&
      typeof parsed.name === 'string'
      ? parsed.name
      : null;
  } catch {
    return null;
  }
}

export function isLeafSelfPackage(options: {
  packageName: string;
  packageRootDir: string;
}): boolean {
  return readLeafManifestName(options.packageRootDir) === options.packageName;
}

export function resolveLeafInstalledPackageDirectory(options: {
  packageName: string;
  packageRootDir: string;
}): string | null {
  return resolveRealPath(
    path.join(
      options.packageRootDir,
      'node_modules',
      ...options.packageName.split('/'),
    ),
  );
}

export function resolveLeafPackageDirectory(options: {
  packageName: string;
  packageRootDir: string;
}): string | null {
  return isLeafSelfPackage(options)
    ? resolveRealPath(options.packageRootDir)
    : resolveLeafInstalledPackageDirectory(options);
}

function isPathInsidePackage(
  packageDirectory: string,
  resolvedPath: string,
): boolean {
  const relativePath = path.relative(packageDirectory, resolvedPath);
  if (relativePath === '') return true;
  return [
    relativePath !== '..',
    !relativePath.startsWith(`..${path.sep}`),
    !path.isAbsolute(relativePath),
  ].every(Boolean);
}

export function isResolvedFromLeafInstalledPackage(options: {
  packageName: string;
  packageRootDir: string;
  resolvedPath: string;
}): boolean {
  const packageDirectory = resolveLeafInstalledPackageDirectory(options);
  const resolvedPath = resolveRealPath(options.resolvedPath);
  return (
    !(packageDirectory === null || resolvedPath === null) &&
    isPathInsidePackage(packageDirectory, resolvedPath)
  );
}
