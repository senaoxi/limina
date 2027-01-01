import type { ResolvedLiminaInputs } from '#config/runner';
import { ancestorDirectories } from '#utils/ancestor-directories';
import {
  normalizeAbsolutePath,
  normalizedBaseName,
  normalizedJoinChild,
  normalizedParentDirectory,
} from '#utils/path';
import type { Stats } from 'node:fs';
import { lstat as lstatAsync } from 'node:fs/promises';
import path from 'pathe';
import type { LiminaCheckIssue } from '../../../../check-reporting/snapshot';
import {
  canonicalProjectedPath,
  createWorkspaceIssue,
  DEFAULT_WORKSPACE_IO_CONCURRENCY,
  displayWorkspacePath,
  isInsideOrEqual,
  isMissingFsError,
  mapWithConcurrency,
} from '../shared';

interface OutputValidationPassState {
  readonly canonicalConfig: string;
  readonly canonicalNamespace: string;
  readonly canonicalPackageAncestors: ReadonlySet<string>;
  readonly canonicalPathCache: Map<string, Promise<string>>;
  readonly configRoot: string;
  readonly lexicalPackageAncestors: ReadonlySet<string>;
  readonly namespaceRoot: string;
}

interface OutputIdentitySet {
  readonly canonicalConfig: string;
  readonly canonicalNamespace: string;
  readonly canonicalOutput: string;
  readonly canonicalPackageAncestors: ReadonlySet<string>;
  readonly configRoot: string;
  readonly lexicalPackageAncestors: ReadonlySet<string>;
  readonly namespaceRoot: string;
  readonly outputRoot: string;
}

function addAncestors(ancestors: Set<string>, root: string): void {
  for (const ancestor of ancestorDirectories(root)) {
    if (ancestors.has(ancestor)) return;
    ancestors.add(ancestor);
  }
}

function collectAncestorSet(roots: readonly string[]): Set<string> {
  const ancestors = new Set<string>();
  for (const root of roots) {
    addAncestors(ancestors, root);
  }
  return ancestors;
}

function joinSuffix(base: string, suffix: readonly string[]): string {
  if (suffix.length === 0) return base;
  const first = suffix.at(-1)!;
  if (base === '/' && /^[A-Za-z]:$/u.test(first)) {
    let result = `${first}/`;
    for (let index = suffix.length - 2; index >= 0; index -= 1) {
      result =
        index === suffix.length - 2
          ? `${result}${suffix[index]!}`
          : `${result}/${suffix[index]!}`;
    }
    return result;
  }
  let result = base;
  for (let index = suffix.length - 1; index >= 0; index -= 1) {
    result = normalizedJoinChild(result, suffix[index]!);
  }
  return result;
}

async function resolveCachedCanonical(
  targetPath: string,
  cache: Map<string, Promise<string>>,
): Promise<string> {
  let pending = cache.get(targetPath);
  if (pending === undefined) {
    pending = canonicalProjectedPath(targetPath);
    cache.set(targetPath, pending);
  }
  return pending;
}

async function resolveMissingOutputCanonical(
  outputRoot: string,
  cache: Map<string, Promise<string>>,
): Promise<string> {
  const suffix: string[] = [normalizedBaseName(outputRoot)];
  let cursor = normalizedParentDirectory(outputRoot);
  if (cursor === outputRoot) return canonicalProjectedPath(outputRoot);

  for (;;) {
    const cached = cache.get(cursor);
    if (cached !== undefined) {
      return joinSuffix(await cached, suffix);
    }
    const stats = await tryReadOutputStats(cursor);
    if (stats !== null) {
      const canonical = await resolveCachedCanonical(cursor, cache);
      return joinSuffix(canonical, suffix);
    }
    const parent = normalizedParentDirectory(cursor);
    if (parent === cursor) return canonicalProjectedPath(outputRoot);
    suffix.push(normalizedBaseName(cursor));
    cursor = parent;
  }
}

async function createValidationPassState(
  config: ResolvedLiminaInputs,
  activatedPackageRoots: readonly string[],
): Promise<OutputValidationPassState> {
  const configRoot = normalizeAbsolutePath(config.rootDir);
  const namespaceRoot = path.join(configRoot, '.limina');
  const normalizedPackages = activatedPackageRoots.map(normalizeAbsolutePath);
  const lexicalPackageAncestors = collectAncestorSet(normalizedPackages);

  const [canonicalConfig, canonicalNamespace, canonicalPackages] =
    await Promise.all([
      canonicalProjectedPath(configRoot),
      canonicalProjectedPath(namespaceRoot),
      mapWithConcurrency(
        normalizedPackages,
        DEFAULT_WORKSPACE_IO_CONCURRENCY,
        canonicalProjectedPath,
      ),
    ]);

  const canonicalPackageAncestors = collectAncestorSet(canonicalPackages);
  const canonicalPathCache = new Map<string, Promise<string>>([
    [configRoot, Promise.resolve(canonicalConfig)],
    [namespaceRoot, Promise.resolve(canonicalNamespace)],
  ]);
  for (const [index, packageRoot] of normalizedPackages.entries()) {
    canonicalPathCache.set(
      packageRoot,
      Promise.resolve(canonicalPackages[index]!),
    );
  }

  return {
    canonicalConfig,
    canonicalNamespace,
    canonicalPackageAncestors,
    canonicalPathCache,
    configRoot,
    lexicalPackageAncestors,
    namespaceRoot,
  };
}

function isEqualsOrContains(parentPath: string, childPath: string): boolean {
  return parentPath === childPath || isInsideOrEqual(parentPath, childPath);
}

function isOverlapsConfigRoot(identities: OutputIdentitySet): boolean {
  return (
    isEqualsOrContains(identities.outputRoot, identities.configRoot) ||
    isEqualsOrContains(identities.canonicalOutput, identities.canonicalConfig)
  );
}

function isOverlapsPackageRoot(identities: OutputIdentitySet): boolean {
  return (
    identities.lexicalPackageAncestors.has(identities.outputRoot) ||
    identities.canonicalPackageAncestors.has(identities.canonicalOutput)
  );
}

function isPathsOverlap(left: string, right: string): boolean {
  return isInsideOrEqual(left, right) || isInsideOrEqual(right, left);
}

function isOverlapsNamespace(identities: OutputIdentitySet): boolean {
  return (
    isPathsOverlap(identities.outputRoot, identities.namespaceRoot) ||
    isPathsOverlap(identities.canonicalOutput, identities.canonicalNamespace)
  );
}

async function tryReadOutputStats(outputRoot: string): Promise<Stats | null> {
  try {
    return await lstatAsync(outputRoot);
  } catch (error) {
    if (isMissingFsError(error)) return null;
    throw error;
  }
}

function existingOutputProblem(stats: Stats | null): string | null {
  return stats === null || stats.isDirectory()
    ? null
    : 'The existing output root is not a directory.';
}

function getConfigOverlapProblem(identities: OutputIdentitySet): string | null {
  return isOverlapsConfigRoot(identities)
    ? 'The output root equals or contains config.rootDir.'
    : null;
}

function getPackageOverlapProblem(
  identities: OutputIdentitySet,
): string | null {
  return isOverlapsPackageRoot(identities)
    ? 'The output root equals or contains an activated package root.'
    : null;
}

function getNamespaceOverlapProblem(
  identities: OutputIdentitySet,
): string | null {
  return isOverlapsNamespace(identities)
    ? 'The output root overlaps the trusted .limina namespace.'
    : null;
}

function firstProblem(problems: readonly (string | null)[]): string | null {
  return problems.find((problem) => problem !== null) ?? null;
}

async function getOutputRootProblem(options: {
  outputRoot: string;
  passState: OutputValidationPassState;
}): Promise<string | null> {
  const outputRoot = normalizeAbsolutePath(options.outputRoot);
  const stats = await tryReadOutputStats(outputRoot);
  // Existing entries always call canonicalProjectedPath to preserve exact
  // symlink resolution and case-folding. Missing outputs derive from the
  // nearest existing ancestor using the pass-local cache.
  const canonicalOutput =
    stats === null
      ? await resolveMissingOutputCanonical(
          outputRoot,
          options.passState.canonicalPathCache,
        )
      : await canonicalProjectedPath(outputRoot);
  const identities: OutputIdentitySet = {
    canonicalConfig: options.passState.canonicalConfig,
    canonicalNamespace: options.passState.canonicalNamespace,
    canonicalOutput,
    canonicalPackageAncestors: options.passState.canonicalPackageAncestors,
    configRoot: options.passState.configRoot,
    lexicalPackageAncestors: options.passState.lexicalPackageAncestors,
    namespaceRoot: options.passState.namespaceRoot,
    outputRoot,
  };
  return firstProblem([
    getConfigOverlapProblem(identities),
    getPackageOverlapProblem(identities),
    getNamespaceOverlapProblem(identities),
    existingOutputProblem(stats),
  ]);
}

export type OutputRootValidator = (
  declaredAt: string,
  outputRoot: string,
) => Promise<LiminaCheckIssue | null>;

// Share config, namespace, and package projections only within one validation
// pass. A workspace with M output declarations and N active packages otherwise
// resolves the same roots M times on each structural change. Always inspect
// each output root on disk.
export function createOutputRootValidator(
  config: ResolvedLiminaInputs,
  activatedPackageRoots: readonly string[],
): OutputRootValidator {
  let passStatePromise: Promise<OutputValidationPassState> | undefined;
  return async (declaredAt, outputRoot) => {
    passStatePromise ??= createValidationPassState(
      config,
      activatedPackageRoots,
    );
    return validateProjectedOutput({
      config,
      declaredAt,
      outputRoot,
      passState: await passStatePromise,
    });
  };
}

export function validateOutputRoot(options: {
  activatedPackageRoots: readonly string[];
  config: ResolvedLiminaInputs;
  declaredAt: string;
  outputRoot: string;
}): Promise<LiminaCheckIssue | null> {
  const validate = createOutputRootValidator(
    options.config,
    options.activatedPackageRoots,
  );
  return validate(options.declaredAt, options.outputRoot);
}

async function validateProjectedOutput(options: {
  config: ResolvedLiminaInputs;
  declaredAt: string;
  outputRoot: string;
  passState: OutputValidationPassState;
}): Promise<LiminaCheckIssue | null> {
  const reason = await getOutputRootProblem({
    outputRoot: options.outputRoot,
    passState: options.passState,
  });
  if (reason === null) return null;
  const outputRoot = normalizeAbsolutePath(options.outputRoot);
  return createWorkspaceIssue({
    code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
    config: options.config,
    evidence: [
      `declaration: ${displayWorkspacePath(options.config.rootDir, options.declaredAt)}`,
      `output root: ${displayWorkspacePath(options.config.rootDir, outputRoot)}`,
    ],
    filePath: options.declaredAt,
    fix: 'Choose a dedicated output directory that does not own workspace or Limina roots.',
    reason,
    title: 'Workspace output root is structurally unsafe',
  });
}
