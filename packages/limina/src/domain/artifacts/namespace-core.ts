import { isNormalizedPosixAbsolutePath } from '#utils/path';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'pathe';

const isWindows = process.platform === 'win32';

export const LIMINA_ARTIFACT_DIR_NAME = '.limina';

const generationTokenBrand: unique symbol = Symbol(
  'ArtifactNamespaceGenerationToken',
);
const namespaceBrand: unique symbol = Symbol('LiminaArtifactNamespace');
const authenticatedNamespaces = new WeakSet<object>();
const authenticatedTokens = new WeakSet<object>();

export interface ArtifactNamespaceGenerationToken {
  readonly [generationTokenBrand]: true;
  readonly generation: number;
  readonly nonce: string;
}

export interface LiminaArtifactNamespace {
  readonly [namespaceBrand]: true;
  readonly canonicalRootDir: string;
  readonly configRootDir: string;
  readonly generation: number;
  readonly generationToken: ArtifactNamespaceGenerationToken;
  readonly rootDir: string;
}

export class ArtifactNamespaceContainmentError extends Error {
  override readonly name = 'ArtifactNamespaceContainmentError';
}

export interface ArtifactSafetyMetricsRecorder {
  record(measurement: {
    readonly count?: number;
    readonly kind?: string;
    readonly name:
      | 'artifact-safety-immediate-recheck'
      | 'artifact-safety-lstat'
      | 'artifact-safety-unique-node';
    readonly provider?: string;
  }): void;
}

export function normalizeArtifactAbsolutePath(value: string): string {
  return !isWindows && isNormalizedPosixAbsolutePath(value)
    ? value
    : path.normalize(path.resolve(value));
}

export function isArtifactPathInsideOrEqual(
  parentPath: string,
  childPath: string,
): boolean {
  if (
    !isWindows &&
    isNormalizedPosixAbsolutePath(parentPath) &&
    isNormalizedPosixAbsolutePath(childPath)
  ) {
    return (
      childPath === parentPath ||
      parentPath === '/' ||
      (childPath.length > parentPath.length &&
        childPath.codePointAt(parentPath.length) === 47 &&
        childPath.startsWith(parentPath))
    );
  }
  const relative = path.relative(parentPath, childPath);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

type SegmentSafetyCheck = (segment: string) => boolean;

const unsafeSegmentChecks: readonly SegmentSafetyCheck[] = [
  (segment) => segment.length === 0,
  (segment) => segment === '.',
  (segment) => segment === '..',
  (segment) => path.isAbsolute(segment),
  (segment) => segment.includes('/'),
  (segment) => segment.includes('\\'),
];

function rejectUnsafeSegment(segment: string): void {
  const isUnsafe = unsafeSegmentChecks.some((check) => check(segment));

  if (isUnsafe) {
    throw new ArtifactNamespaceContainmentError(
      `Unsafe generated-artifact path segment: ${JSON.stringify(segment)}.`,
    );
  }
}

export function createLiminaArtifactNamespace(options: {
  generation: number;
  rootDir: string;
}): LiminaArtifactNamespace {
  const configRootDirectory = normalizeArtifactAbsolutePath(options.rootDir);
  const canonicalConfigRootDirectory = normalizeArtifactAbsolutePath(
    realpathSync.native(configRootDirectory),
  );
  const generationToken = Object.freeze({
    [generationTokenBrand]: true as const,
    generation: options.generation,
    nonce: randomUUID(),
  });
  const namespace = Object.freeze({
    [namespaceBrand]: true as const,
    canonicalRootDir: path.join(
      canonicalConfigRootDirectory,
      LIMINA_ARTIFACT_DIR_NAME,
    ),
    configRootDir: configRootDirectory,
    generation: options.generation,
    generationToken,
    rootDir: path.join(configRootDirectory, LIMINA_ARTIFACT_DIR_NAME),
  });

  authenticatedTokens.add(generationToken);
  authenticatedNamespaces.add(namespace);
  return namespace;
}

export function assertArtifactNamespaceGenerationToken(
  token: ArtifactNamespaceGenerationToken,
): void {
  if (!authenticatedTokens.has(token)) {
    throw new ArtifactNamespaceContainmentError(
      'Unauthenticated artifact namespace generation token.',
    );
  }
}

export function assertLiminaArtifactNamespace(
  namespace: LiminaArtifactNamespace,
): void {
  if (!authenticatedNamespaces.has(namespace)) {
    throw new ArtifactNamespaceContainmentError(
      'Unauthenticated Limina artifact namespace capability.',
    );
  }

  assertArtifactNamespaceGenerationToken(namespace.generationToken);
}

export function assertArtifactPathLexicallyContained(
  namespace: LiminaArtifactNamespace,
  targetPath: string,
): void {
  assertLiminaArtifactNamespace(namespace);
  const normalizedTarget = normalizeArtifactAbsolutePath(targetPath);

  if (!isArtifactPathInsideOrEqual(namespace.rootDir, normalizedTarget)) {
    throw new ArtifactNamespaceContainmentError(
      `Generated-artifact path escapes the trusted namespace: ${targetPath}.`,
    );
  }
}

export function resolveArtifactNamespacePath(
  namespace: LiminaArtifactNamespace,
  ...segments: readonly string[]
): string {
  assertLiminaArtifactNamespace(namespace);

  for (const segment of segments) {
    rejectUnsafeSegment(segment);
  }

  const targetPath = normalizeArtifactAbsolutePath(
    path.join(namespace.rootDir, ...segments),
  );
  assertArtifactPathLexicallyContained(namespace, targetPath);
  return targetPath;
}

type RelativePathSafetyCheck = (options: {
  normalized: string;
  relativePath: string;
}) => boolean;

const unsafeRelativePathChecks: readonly RelativePathSafetyCheck[] = [
  ({ relativePath }) => relativePath.length === 0,
  ({ relativePath }) => path.isAbsolute(relativePath),
  ({ normalized }) => normalized === '..',
  ({ normalized }) => normalized.startsWith(`..${path.sep}`),
];

function assertSafeRelativePath(
  relativePath: string,
  normalized: string,
): void {
  const isUnsafe = unsafeRelativePathChecks.some((check) =>
    check({ normalized, relativePath }),
  );

  if (isUnsafe) {
    throw new ArtifactNamespaceContainmentError(
      `Unsafe generated-artifact relative path: ${JSON.stringify(relativePath)}.`,
    );
  }
}

function isCleanNormalizedPosixRelativePath(value: string): boolean {
  const length = value.length;
  if (length === 0) return false;
  const first = value.codePointAt(0);
  if (
    first === 47 ||
    value.codePointAt(length - 1) === 47 ||
    value.includes('\\') ||
    value.includes('//') ||
    value.includes(':')
  )
    return false;
  if (first === 46) {
    if (length === 1) return false;
    const second = value.codePointAt(1);
    if (second === 47) return false;
    if (second === 46 && (length === 2 || value.codePointAt(2) === 47))
      return false;
  }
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
  return true;
}

export function resolveArtifactNamespaceRelativePath(
  namespace: LiminaArtifactNamespace,
  relativePath: string,
  mode?: 'strict',
): string {
  assertLiminaArtifactNamespace(namespace);
  if (
    !isWindows &&
    isCleanNormalizedPosixRelativePath(relativePath) &&
    isNormalizedPosixAbsolutePath(namespace.rootDir)
  ) {
    const targetPath =
      namespace.rootDir === '/'
        ? `/${relativePath}`
        : `${namespace.rootDir}/${relativePath}`;
    if (isArtifactPathInsideOrEqual(namespace.rootDir, targetPath)) {
      return targetPath;
    }
  }
  // Wire paths must pass the segment checks before any normalization.
  if (mode === 'strict') {
    return resolveArtifactNamespacePath(namespace, ...relativePath.split('/'));
  }
  const normalized = path.normalize(relativePath);
  assertSafeRelativePath(relativePath, normalized);
  const targetPath = normalizeArtifactAbsolutePath(
    path.join(namespace.rootDir, normalized),
  );
  assertArtifactPathLexicallyContained(namespace, targetPath);
  return targetPath;
}

export function toArtifactNamespaceRelativePath(
  namespace: LiminaArtifactNamespace,
  targetPath: string,
): string {
  assertLiminaArtifactNamespace(namespace);
  if (
    !isWindows &&
    isNormalizedPosixAbsolutePath(namespace.rootDir) &&
    isNormalizedPosixAbsolutePath(targetPath)
  ) {
    if (targetPath === namespace.rootDir) {
      throw new ArtifactNamespaceContainmentError(
        'The artifact namespace root is not a file ownership entry.',
      );
    }
    if (namespace.rootDir === '/') return targetPath.slice(1);
    if (
      targetPath.length > namespace.rootDir.length &&
      targetPath.codePointAt(namespace.rootDir.length) === 47 &&
      targetPath.startsWith(namespace.rootDir)
    ) {
      return targetPath.slice(namespace.rootDir.length + 1);
    }
    throw new ArtifactNamespaceContainmentError(
      `Generated-artifact path escapes the trusted namespace: ${targetPath}.`,
    );
  }
  assertArtifactPathLexicallyContained(namespace, targetPath);
  const relativePath = path.relative(
    namespace.rootDir,
    normalizeArtifactAbsolutePath(targetPath),
  );

  if (relativePath.length === 0) {
    throw new ArtifactNamespaceContainmentError(
      'The artifact namespace root is not a file ownership entry.',
    );
  }

  return relativePath.split(path.sep).join('/');
}

export function createExternalArtifactStableId(
  rootRelativeDisplayPackageRoot: string,
): string {
  return createHash('sha256')
    .update(`v1\0${rootRelativeDisplayPackageRoot}`)
    .digest('hex');
}
