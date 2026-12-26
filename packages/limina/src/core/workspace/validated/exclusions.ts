import type {
  RegionExcludeConfig,
  RegionExcludeKind,
  RegionScopeConfig,
  ResolvedLiminaInputs,
} from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath, normalizeSlashes } from '#utils/path';
import rawPicomatch from 'picomatch';
import type { WorkspacePackage } from '../actions';
import type { WorkspaceRootRegionBoundary } from '../regions';
import { displayWorkspacePath } from './shared';
import type { WorkspaceDescriptorCandidate } from './types';

export interface CompiledExclusionPattern {
  index: number;
  matches: (value: string) => boolean;
  pattern: string;
}

export interface CompiledExclusionRule {
  entry: RegionExcludeConfig;
  index: number;
  matchers: CompiledExclusionPattern[];
}

interface ExclusionCandidate {
  kind: RegionExcludeKind;
  rootDir: string;
}

interface UnmatchedExclusionPattern {
  matcher: CompiledExclusionPattern;
  rule: CompiledExclusionRule;
}

interface NestedPackageMismatchContext {
  workspaceBoundaryRoots: ReadonlySet<string>;
  workspacePackageRoots: ReadonlySet<string>;
}

const picomatch = rawPicomatch as unknown as (
  pattern: string,
  options?: { dot?: boolean; posixSlashes?: boolean },
) => (value: string) => boolean;

function normalizeExcludePattern(pattern: string): string {
  return normalizeSlashes(pattern.trim()).replaceAll(/^\.\//gu, '');
}

function regionExclusions(
  scope: RegionScopeConfig | undefined,
): RegionExcludeConfig[] {
  return scope?.exclude ?? [];
}

export function compileExclusionRules(
  config: ResolvedLiminaInputs,
): CompiledExclusionRule[] {
  return regionExclusions(config.regions?.scope).map((entry, index) => ({
    entry,
    index,
    matchers: entry.include.map((pattern, patternIndex) => ({
      index: patternIndex,
      matches: picomatch(normalizeExcludePattern(pattern), {
        dot: true,
        posixSlashes: true,
      }),
      pattern,
    })),
  }));
}

export function findExactExclusions(options: {
  config: ResolvedLiminaInputs;
  kind: ExclusionCandidate['kind'];
  rootDir: string;
  rules: readonly CompiledExclusionRule[];
}): CompiledExclusionRule[] {
  const relativeRoot = displayWorkspacePath(
    options.config.rootDir,
    options.rootDir,
  );
  return options.rules.filter((rule) => {
    return (
      rule.entry.kind === options.kind &&
      rule.matchers.some(({ matches }) => matches(relativeRoot))
    );
  });
}

export function applyWorkspacePackageExclusions(options: {
  config: ResolvedLiminaInputs;
  rawPackages: readonly WorkspacePackage[];
  rules: readonly CompiledExclusionRule[];
}): WorkspacePackage[] {
  return options.rawPackages.filter((workspacePackage) => {
    const matches = findExactExclusions({
      config: options.config,
      kind: 'workspace-package',
      rootDir: workspacePackage.directory,
      rules: options.rules,
    });
    return matches.length === 0;
  });
}

function isCandidateMatchesPattern(options: {
  candidate: ExclusionCandidate;
  config: ResolvedLiminaInputs;
  matcher: CompiledExclusionPattern;
  rule: CompiledExclusionRule;
}): boolean {
  if (options.candidate.kind !== options.rule.entry.kind) return false;
  const candidatePath = displayWorkspacePath(
    options.config.rootDir,
    options.candidate.rootDir,
  );
  return options.matcher.matches(candidatePath);
}

function validateCandidateMatch(options: {
  candidate: ExclusionCandidate;
  config: ResolvedLiminaInputs;
  rules: readonly CompiledExclusionRule[];
}): void {
  const matches = findExactExclusions({
    config: options.config,
    kind: options.candidate.kind,
    rootDir: options.candidate.rootDir,
    rules: options.rules,
  });
  if (matches.length < 2) return;
  throw new Error(
    `Multiple regions.scope.exclude rules match ${options.candidate.kind} ${displayWorkspacePath(options.config.rootDir, options.candidate.rootDir)}.`,
  );
}

function findUnmatchedPattern(options: {
  candidates: readonly ExclusionCandidate[];
  config: ResolvedLiminaInputs;
  rules: readonly CompiledExclusionRule[];
}): UnmatchedExclusionPattern | undefined {
  for (const rule of options.rules) {
    for (const matcher of rule.matchers) {
      const hasMatch = options.candidates.some((candidate) =>
        isCandidateMatchesPattern({
          candidate,
          config: options.config,
          matcher,
          rule,
        }),
      );
      if (!hasMatch) return { matcher, rule };
    }
  }
  return undefined;
}

function findMatchedDisplayRoots(options: {
  config: ResolvedLiminaInputs;
  matcher: CompiledExclusionPattern;
  roots: Iterable<string>;
}): string[] {
  const matched = new Set<string>();
  for (const rootDirectory of options.roots) {
    const relativeRoot = displayWorkspacePath(
      options.config.rootDir,
      rootDirectory,
    );
    if (options.matcher.matches(relativeRoot)) matched.add(relativeRoot);
  }
  return [...matched].sort(compareCodeUnits);
}

function buildNestedPackageMismatchHints(options: {
  config: ResolvedLiminaInputs;
  matcher: CompiledExclusionPattern;
  mismatchContext: NestedPackageMismatchContext;
}): string[] {
  const hints: string[] = [];
  const matchedWorkspacePackages = findMatchedDisplayRoots({
    config: options.config,
    matcher: options.matcher,
    roots: options.mismatchContext.workspacePackageRoots,
  });
  if (matchedWorkspacePackages.length > 0) {
    hints.push(
      `Matched workspace package(s): ${matchedWorkspacePackages.join(', ')}. Use kind 'workspace-package' to exclude workspace packages.`,
    );
  }
  const nonPackageWorkspaceRoots = [
    ...options.mismatchContext.workspaceBoundaryRoots,
  ].filter(
    (rootDirectory) =>
      !options.mismatchContext.workspacePackageRoots.has(rootDirectory),
  );
  const matchedWorkspaceRoots = findMatchedDisplayRoots({
    config: options.config,
    matcher: options.matcher,
    roots: nonPackageWorkspaceRoots,
  });
  if (matchedWorkspaceRoots.length > 0) {
    hints.push(
      `Matched nested workspace root(s): ${matchedWorkspaceRoots.join(', ')}. Nested workspace roots are fixed boundaries and cannot be excluded with kind 'nested-package'.`,
    );
  }
  return hints;
}

function formatUnmatchedPatternError(options: {
  config: ResolvedLiminaInputs;
  mismatchContext?: NestedPackageMismatchContext;
  unmatched: UnmatchedExclusionPattern;
}): string {
  const { matcher, rule } = options.unmatched;
  const base = `regions.scope.exclude[${rule.index}].include[${matcher.index}] ("${matcher.pattern}") does not match an exact governance candidate for kind '${rule.entry.kind}'.`;
  if (
    rule.entry.kind !== 'nested-package' ||
    options.mismatchContext === undefined
  ) {
    return base;
  }
  const hints = buildNestedPackageMismatchHints({
    config: options.config,
    matcher,
    mismatchContext: options.mismatchContext,
  });
  return hints.length === 0 ? base : `${base} ${hints.join(' ')}`;
}

function validateExclusionRules(options: {
  candidates: readonly ExclusionCandidate[];
  config: ResolvedLiminaInputs;
  mismatchContext?: NestedPackageMismatchContext;
  rules: readonly CompiledExclusionRule[];
}): void {
  for (const candidate of options.candidates) {
    validateCandidateMatch({ ...options, candidate });
  }
  const unmatched = findUnmatchedPattern(options);
  if (unmatched === undefined) return;
  throw new Error(
    formatUnmatchedPatternError({
      config: options.config,
      mismatchContext: options.mismatchContext,
      unmatched,
    }),
  );
}

export function validateWorkspacePackageExclusions(options: {
  config: ResolvedLiminaInputs;
  rawPackages: readonly WorkspacePackage[];
  rules: readonly CompiledExclusionRule[];
}): void {
  validateExclusionRules({
    candidates: options.rawPackages.map((workspacePackage) => ({
      kind: 'workspace-package',
      rootDir: workspacePackage.directory,
    })),
    config: options.config,
    rules: options.rules.filter(
      (rule) => rule.entry.kind === 'workspace-package',
    ),
  });
}

export function validateNestedPackageExclusions(options: {
  config: ResolvedLiminaInputs;
  rawPackages: readonly WorkspacePackage[];
  rules: readonly CompiledExclusionRule[];
  stableCandidates: readonly WorkspaceDescriptorCandidate[];
  workspaceBoundaries: readonly WorkspaceRootRegionBoundary[];
}): void {
  const workspacePackageRoots = new Set(
    options.rawPackages.map((workspacePackage) =>
      normalizeAbsolutePath(workspacePackage.directory),
    ),
  );
  const workspaceBoundaryRoots = new Set(
    options.workspaceBoundaries.map((boundary) =>
      normalizeAbsolutePath(boundary.rootDir),
    ),
  );
  const candidates = options.stableCandidates
    .filter((candidate) => candidate.kind === 'package-json')
    .filter((candidate) => {
      const rootDirectory = normalizeAbsolutePath(candidate.rootDir);
      return (
        rootDirectory !== normalizeAbsolutePath(candidate.ownerDirectory) &&
        !workspacePackageRoots.has(rootDirectory) &&
        !workspaceBoundaryRoots.has(rootDirectory)
      );
    })
    .map((candidate) => ({
      kind: 'nested-package' as const,
      rootDir: candidate.rootDir,
    }));
  validateExclusionRules({
    candidates,
    config: options.config,
    mismatchContext: {
      workspaceBoundaryRoots,
      workspacePackageRoots,
    },
    rules: options.rules.filter((rule) => rule.entry.kind === 'nested-package'),
  });
}
