import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from 'pathe';

export function toPosixPath(value: string): string {
  return normalizeSlashes(value);
}

const isWindows = process.platform === 'win32';
const MAX_VERIFIED_POSIX_PATHS = 65_536;
const verifiedNormalizedPosixPaths = new Set<string>();

export function isNormalizedPosixAbsolutePath(value: string): boolean {
  if (typeof value !== 'string') return false;
  if (verifiedNormalizedPosixPaths.has(value)) return true;
  const length = value.length;
  if (length === 0 || value.codePointAt(0) !== 47) return false;
  if (length === 1) return true;
  if (
    value.codePointAt(length - 1) === 47 ||
    value.includes('\\') ||
    value.includes('//')
  )
    return false;
  let dot = value.indexOf('/.');
  while (dot !== -1) {
    const after = value.codePointAt(dot + 2);
    if (after === undefined || after === 47) return false;
    if (after === 46) {
      const third = value.codePointAt(dot + 3);
      if (third === undefined || third === 47) return false;
    }
    dot = value.indexOf('/.', dot + 2);
  }
  if (verifiedNormalizedPosixPaths.size >= MAX_VERIFIED_POSIX_PATHS) {
    verifiedNormalizedPosixPaths.clear();
  }
  verifiedNormalizedPosixPaths.add(value);
  return true;
}

export function normalizeAbsolutePath(value: string): string {
  if (!isWindows && isNormalizedPosixAbsolutePath(value)) return value;
  return /^[A-Za-z]:[/\\]/u.test(value)
    ? normalizeAbsolutePathIdentity(value)
    : resolve(value);
}

/**
 * Fast parent directory for an already-normalized absolute path.
 */
export function normalizedParentDirectory(value: string): string {
  if (!isWindows && value.codePointAt(0) === 47) {
    const slash = value.lastIndexOf('/');
    return slash <= 0 ? '/' : value.slice(0, slash);
  }
  return dirname(value);
}

/**
 * Fast basename for an already-normalized absolute path.
 */
export function normalizedBaseName(value: string): string {
  if (!isWindows && value.codePointAt(0) === 47) {
    const slash = value.lastIndexOf('/');
    return slash === -1 ? value : value.slice(slash + 1);
  }
  return basename(value);
}

/**
 * Fast child join for an already-normalized parent path and single segment name.
 */
export function normalizedJoinChild(parent: string, child: string): string {
  if (!isWindows && parent.codePointAt(0) === 47) {
    return parent === '/' ? `/${child}` : `${parent}/${child}`;
  }
  return join(parent, child);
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
  if (
    !isWindows &&
    isNormalizedPosixAbsolutePath(rootDirectory) &&
    isNormalizedPosixAbsolutePath(absolutePath)
  ) {
    if (rootDirectory === absolutePath) return '.';
    if (rootDirectory === '/') return absolutePath.slice(1);
    if (
      absolutePath.length > rootDirectory.length &&
      absolutePath.codePointAt(rootDirectory.length) === 47 &&
      absolutePath.startsWith(rootDirectory)
    )
      return absolutePath.slice(rootDirectory.length + 1);
  }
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
  if (
    !isWindows &&
    isNormalizedPosixAbsolutePath(filePath) &&
    isNormalizedPosixAbsolutePath(directoryPath)
  ) {
    return (
      filePath === directoryPath ||
      directoryPath === '/' ||
      (filePath.length > directoryPath.length &&
        filePath.codePointAt(directoryPath.length) === 47 &&
        filePath.startsWith(directoryPath))
    );
  }
  const normalizedFilePath = normalizeComparableAbsolutePath(filePath);
  const normalizedDirectoryPath =
    normalizeComparableAbsolutePath(directoryPath);
  const relativePath = relative(normalizedDirectoryPath, normalizedFilePath);

  return (
    relativePath.length === 0 || isRelativePathInsideDirectory(relativePath)
  );
}
