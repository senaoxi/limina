import { normalizeSlashes } from '#utils/path';
import path from 'pathe';
import rawPicomatch from 'picomatch';

export type PathFilterCandidateKind = 'file' | 'package-manifest';

export interface PathFilterCandidate {
  kind: PathFilterCandidateKind;
  path: string;
  /**
  Additional path roots used only for scope matching.
  */
  scopeRelativeTo?: readonly string[];
}

export interface CompiledPathFilter {
  matchesCandidates(candidates: readonly PathFilterCandidate[]): boolean;
  matchesPath(candidatePath: string): boolean;
}

const picomatch = rawPicomatch as unknown as (
  pattern: string,
  options?: { dot?: boolean; posixSlashes?: boolean },
) => (value: string) => boolean;

function hasGlobSyntax(value: string): boolean {
  return /[*?[\]{}()!+]/u.test(value);
}

function isSimpleRelativePosixPath(value: string): boolean {
  const length = value.length;
  if (length === 0) return false;
  const first = value.codePointAt(0);
  if (first === 0x2f || first === 0x2e) return false; // '/' or '.'
  if (value.codePointAt(length - 1) === 0x2f) return false; // trailing '/'
  if (
    value.includes('\\') ||
    value.includes(':') ||
    value.includes('//') ||
    value.includes('/./') ||
    value.includes('/../') ||
    value.endsWith('/.') ||
    value.endsWith('/..')
  ) {
    return false;
  }
  return true;
}

function normalizeRelativePath(value: string): string {
  if (isSimpleRelativePosixPath(value)) {
    return value;
  }
  const normalized = normalizeSlashes(path.normalize(normalizeSlashes(value)));
  return normalized === '' ? '.' : normalized;
}

function normalizeCandidatePath(
  candidatePath: string,
  rootDirectory?: string,
): string {
  if (isSimpleRelativePosixPath(candidatePath)) {
    return candidatePath;
  }

  const normalizedPath = normalizeSlashes(candidatePath);

  if (!rootDirectory) {
    return normalizeRelativePath(normalizedPath);
  }

  const absolutePath = path.isAbsolute(normalizedPath)
    ? normalizedPath
    : path.resolve(rootDirectory, normalizedPath);
  return normalizeRelativePath(path.relative(rootDirectory, absolutePath));
}

function normalizeFilterPath(value: string, rootDirectory?: string): string {
  const normalizedValue = normalizeSlashes(value.trim());

  return normalizeRelativePath(
    rootDirectory && path.isAbsolute(normalizedValue)
      ? path.relative(rootDirectory, normalizedValue)
      : normalizedValue,
  );
}

function resolveAbsoluteCandidatePath(
  candidatePath: string,
  rootDirectory: string | undefined,
): string | undefined {
  if (path.isAbsolute(candidatePath)) {
    return candidatePath;
  }

  return rootDirectory === undefined
    ? undefined
    : path.resolve(rootDirectory, candidatePath);
}

type ScopeMatcher = (candidatePath: string) => boolean;

function compileScopeMatcher(
  scope: string,
  rootDirectory?: string,
): ScopeMatcher {
  const normalizedScope = normalizeFilterPath(scope, rootDirectory);
  if (!hasGlobSyntax(normalizedScope)) {
    if (normalizedScope === '.') {
      return (candidatePath) => !candidatePath.startsWith('../');
    }
    const prefix = `${normalizedScope}/`;
    return (candidatePath) =>
      candidatePath === normalizedScope || candidatePath.startsWith(prefix);
  }
  return picomatch(normalizedScope, {
    dot: true,
    posixSlashes: true,
  });
}

function isMatchesAnyScopeMatcher(
  candidatePath: string,
  matchers: readonly ScopeMatcher[],
): boolean {
  for (const matcher of matchers) {
    if (matcher(candidatePath)) return true;
  }
  return false;
}

export function compileFileFilters(
  files: readonly string[],
  rootDirectory?: string,
): CompiledPathFilter {
  const selectedFiles = new Set<string>();
  for (const file of files) {
    selectedFiles.add(normalizeFilterPath(file, rootDirectory));
  }
  const isMatchesPath = (candidatePath: string): boolean =>
    selectedFiles.has(normalizeCandidatePath(candidatePath, rootDirectory));
  return {
    matchesCandidates(candidates) {
      for (const candidate of candidates) {
        if (isMatchesPath(candidate.path)) return true;
      }
      return false;
    },
    matchesPath: isMatchesPath,
  };
}

export function compileScopeFilters(
  scopes: readonly string[],
  rootDirectory?: string,
): CompiledPathFilter {
  const matchers: ScopeMatcher[] = scopes.map((scope) =>
    compileScopeMatcher(scope, rootDirectory),
  );
  const isMatchesPath = (candidatePath: string): boolean =>
    isMatchesAnyScopeMatcher(
      normalizeCandidatePath(candidatePath, rootDirectory),
      matchers,
    );
  return {
    matchesCandidates(candidates) {
      for (const candidate of candidates) {
        if (isMatchesPath(candidate.path)) return true;
        const scopeRoots = candidate.scopeRelativeTo;
        if (scopeRoots === undefined || scopeRoots.length === 0) continue;
        const absolutePath = resolveAbsoluteCandidatePath(
          candidate.path,
          rootDirectory,
        );
        if (absolutePath === undefined) continue;
        for (const scopeRoot of scopeRoots) {
          const alternativePath = normalizeRelativePath(
            path.relative(scopeRoot, absolutePath),
          );
          if (isMatchesAnyScopeMatcher(alternativePath, matchers)) return true;
        }
      }
      return false;
    },
    matchesPath: isMatchesPath,
  };
}

export function isPathCandidatesMatchFileFilters(options: {
  candidates: readonly PathFilterCandidate[];
  files: readonly string[];
  rootDir?: string;
}): boolean {
  return (
    options.files.length > 0 &&
    options.candidates.length > 0 &&
    compileFileFilters(options.files, options.rootDir).matchesCandidates(
      options.candidates,
    )
  );
}

export function isPathCandidatesMatchScopeFilters(options: {
  candidates: readonly PathFilterCandidate[];
  rootDir?: string;
  scopes: readonly string[];
}): boolean {
  return (
    options.scopes.length > 0 &&
    options.candidates.length > 0 &&
    compileScopeFilters(options.scopes, options.rootDir).matchesCandidates(
      options.candidates,
    )
  );
}
