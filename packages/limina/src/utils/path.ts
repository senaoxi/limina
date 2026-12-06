import { isAbsolute, normalize, relative, resolve } from 'pathe';

export function toPosixPath(value: string): string {
  return normalizeSlashes(value);
}

const isWindows = process.platform === 'win32';

function isNormalizedPosixAbsolutePath(value: string): boolean {
  if (typeof value !== 'string') return false;
  const length = value.length;
  if (length === 0 || value.codePointAt(0) !== 47) return false;
  if (length === 1) return true;
  if (value.codePointAt(length - 1) === 47) return false;
  for (let index = 0; index < length; index += 1) {
    const code = value.codePointAt(index);
    if (code === 92) return false;
    if (code !== 47) continue;
    const next = value.codePointAt(index + 1);
    if (next === 47) return false;
    if (next !== 46) continue;
    const after = value.codePointAt(index + 2);
    if (after === undefined || after === 47) return false;
    if (after !== 46) continue;
    const third = value.codePointAt(index + 3);
    if (third === undefined || third === 47) return false;
  }
  return true;
}

export function normalizeAbsolutePath(value: string): string {
  if (!isWindows && isNormalizedPosixAbsolutePath(value)) return value;
  return /^[A-Za-z]:[/\\]/u.test(value)
    ? normalizeAbsolutePathIdentity(value)
    : resolve(value);
}

export function isInsideNodeModules(filePath: string): boolean {
  const normalized = normalizeAbsolutePath(filePath);
  return (
    normalized.includes('/node_modules/') ||
    normalized.endsWith('/node_modules')
  );
}

export function toRelativePath(
  rootDirectory: string,
  absolutePath: string,
): string {
  const relativePath = relative(rootDirectory, resolve(absolutePath));

  return relativePath.length === 0 ? '.' : relativePath;
}

export function normalizeSlashes(value: string): string {
  return value.replaceAll('\\', '/');
}

export function normalizeAbsolutePathIdentity(value: string): string {
  const normalizedPath = normalize(value);

  return normalizedPath.length > 1 && !/^[A-Za-z]:\/$/u.test(normalizedPath)
    ? normalizedPath.replace(/\/+$/u, '')
    : normalizedPath;
}

function normalizeComparableAbsolutePath(value: string): string {
  return normalizeAbsolutePathIdentity(
    isAbsolute(value) ? value : resolve(value),
  );
}

function isRelativePathInsideDirectory(relativePath: string): boolean {
  return (
    relativePath !== '..' &&
    !relativePath.startsWith('../') &&
    !isAbsolute(relativePath)
  );
}

export function isPathInsideDirectory(
  filePath: string,
  directoryPath: string,
): boolean {
  const normalizedFilePath = normalizeComparableAbsolutePath(filePath);
  const normalizedDirectoryPath =
    normalizeComparableAbsolutePath(directoryPath);
  const relativePath = relative(normalizedDirectoryPath, normalizedFilePath);

  return (
    relativePath.length === 0 || isRelativePathInsideDirectory(relativePath)
  );
}
