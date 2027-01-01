import type { CheckerName, ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import { LiminaStructuredError } from '../../check-reporting/errors';
import { AnalysisInputDriftError } from '../analysis-cache/contracts';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import { collectOwnershipScope } from './auto-checker-scope';
import type { SourceConfigCandidate } from './auto-checker-types';
import type { BuildOutputDiagnostics } from './build-output-diagnostics';
import type {
  CheckerOwnershipPlan,
  SolutionOwnershipState,
  TypeConfigOwnershipState,
} from './checker-ownership-types';
import { createPendingSemanticAuthority } from './checker-semantic-authority';
import { createGeneratedGraphStructuredError } from './problems';
import {
  collectReferenceCycles,
  type ReferenceCycle,
} from './reference-validation';
import type { AutoScope } from './types';

export function collectOwnershipScopes(options: {
  buildOutputDiagnostics?: BuildOutputDiagnostics;
  onInputError?: (configPath: string, error: Error) => void;
  onProblems?: (problems: string[]) => void;
  activatedRegions: WorkspaceRegionPathIndex;
  config: ResolvedLiminaInputs;
  entryConfigPaths: readonly string[];
  explicitOwnerByEntryPath: ReadonlyMap<string, CheckerName>;
}): AutoScope[] {
  const explicitOwnerByConfigPath = new Map(options.explicitOwnerByEntryPath);
  const scopes: AutoScope[] = [];
  const seenProblems = new Set<string>();
  const reportProblems =
    options.onProblems === undefined
      ? undefined
      : (problems: string[]) => {
          const unique: string[] = [];
          for (const problem of problems) {
            if (seenProblems.has(problem)) continue;
            seenProblems.add(problem);
            unique.push(problem);
          }
          if (unique.length > 0) options.onProblems!(unique);
        };
  const entries = [...options.entryConfigPaths].sort(
    (left, right) =>
      Number(explicitOwnerByConfigPath.has(right)) -
      Number(explicitOwnerByConfigPath.has(left)),
  );
  for (const entryConfigPath of entries) {
    if (
      !options.explicitOwnerByEntryPath.has(entryConfigPath) &&
      explicitOwnerByConfigPath.has(entryConfigPath)
    )
      continue;
    try {
      const explicitChecker =
        options.explicitOwnerByEntryPath.get(entryConfigPath);
      const scope = collectOwnershipScope({
        activatedRegions: options.activatedRegions,
        buildOutputDiagnostics: options.buildOutputDiagnostics,
        config: options.config,
        onInputError: options.onInputError,
        onProblems: reportProblems,
        checkerName: explicitChecker,
        explicitOwnerByConfigPath,
        entryConfigPath,
      });
      scopes.push(scope);
      if (explicitChecker !== undefined) {
        for (const path of scope.collection.projectConfigPaths)
          explicitOwnerByConfigPath.set(path, explicitChecker);
      }
    } catch (error) {
      if (error instanceof AnalysisInputDriftError) throw error;
      if (
        options.onInputError !== undefined &&
        error instanceof Error &&
        !(error instanceof LiminaStructuredError)
      ) {
        options.onInputError(entryConfigPath, error);
        continue;
      }
      if (reportProblems === undefined) throw error;
      reportProblems([
        `Checker scope discovery failed: ${entryConfigPath}\n${error instanceof Error ? error.message : String(error)}`,
      ]);
    }
  }
  return scopes;
}

export function createCandidateByConfigPath(
  scopes: readonly AutoScope[],
): Map<string, SourceConfigCandidate> {
  const candidates = new Map<string, SourceConfigCandidate>();
  for (const scope of [...scopes].sort(compareScopeAuthority)) {
    for (const candidate of scope.candidates)
      if (!candidates.has(candidate.configPath))
        candidates.set(candidate.configPath, candidate);
  }
  return candidates;
}

function compareScopeAuthority(left: AutoScope, right: AutoScope): number {
  return (
    Number(right.authoritativeChecker !== undefined) -
    Number(left.authoritativeChecker !== undefined)
  );
}

function collectScopeConfigPaths(scope: AutoScope): string[] {
  return [
    ...scope.collection.projectConfigPaths,
    ...scope.collection.solutionConfigPaths,
  ];
}

function collectAuthoritativeConfigPaths(
  scopes: readonly AutoScope[],
): Set<string> {
  return new Set(
    scopes.flatMap((scope) =>
      scope.authoritativeChecker === undefined
        ? []
        : collectScopeConfigPaths(scope),
    ),
  );
}

function addSolutionReferences(
  references: Map<string, Set<string>>,
  solutionPath: string,
  targetPaths: readonly string[],
): void {
  const values = references.get(solutionPath);
  if (values === undefined) {
    references.set(solutionPath, new Set(targetPaths));
    return;
  }
  for (const targetPath of targetPaths) values.add(targetPath);
}

export function createDirectSolutionReferences(
  scopes: readonly AutoScope[],
): Map<string, string[]> {
  const references = new Map<string, Set<string>>();
  const authoritativePaths = collectAuthoritativeConfigPaths(scopes);
  for (const scope of [...scopes].sort(compareScopeAuthority)) {
    addScopeSolutionReferences({ authoritativePaths, references, scope });
  }
  return new Map(
    [...references].map(([solutionPath, targetPaths]) => [
      solutionPath,
      [...targetPaths].sort(compareCodeUnits),
    ]),
  );
}

function addScopeSolutionReferences(options: {
  authoritativePaths: ReadonlySet<string>;
  references: Map<string, Set<string>>;
  scope: AutoScope;
}): void {
  for (const [solutionPath, targetPaths] of options.scope.collection
    .solutionReferencesBySourcePath) {
    if (
      shouldSkipAutoSolution(
        options.scope,
        solutionPath,
        options.authoritativePaths,
      )
    )
      continue;
    addSolutionReferences(options.references, solutionPath, targetPaths);
  }
}

function shouldSkipAutoSolution(
  scope: AutoScope,
  solutionPath: string,
  authoritativePaths: ReadonlySet<string>,
): boolean {
  return (
    scope.authoritativeChecker === undefined &&
    authoritativePaths.has(solutionPath)
  );
}

interface LeafTraversal {
  directReferences: ReadonlyMap<string, string[]>;
  leaves: Set<string>;
  candidates: ReadonlyMap<string, SourceConfigCandidate>;
  visited: Set<string>;
  visiting: Set<string>;
}

function isAddProjectLeaf(
  traversal: LeafTraversal,
  configPath: string,
): boolean {
  if (!traversal.candidates.has(configPath)) return false;
  traversal.leaves.add(configPath);
  return true;
}

function shouldSkipVisit(
  traversal: LeafTraversal,
  configPath: string,
): boolean {
  return (
    isAddProjectLeaf(traversal, configPath) || traversal.visited.has(configPath)
  );
}

function formatSolutionReferenceCycle(
  cycle: ReferenceCycle,
  rootDirectory?: string,
): string {
  const display = (value: string) =>
    rootDirectory === undefined ? value : toRelativePath(rootDirectory, value);
  return [
    'Circular solution references:',
    `  config: ${display(cycle.members[0]!)}`,
    ...cycle.members.map((member) => `  solution: ${display(member)}`),
    '  references in cycle:',
    ...cycle.edges.map(
      (edge) => `  reference: ${display(edge.from)} -> ${display(edge.to)}`,
    ),
    '  reason: TypeScript solution tsconfig references must be acyclic (including self-references).',
    '  fix: remove the cyclic reference from the solution tsconfig.json.',
  ].join('\n');
}

function assertAcyclicSolutionReferences(options: {
  config?: ResolvedLiminaInputs;
  directReferences: ReadonlyMap<string, string[]>;
}): void {
  const graph = new Map<string, Set<string>>();
  for (const [solutionPath, targets] of options.directReferences) {
    graph.set(solutionPath, new Set(targets));
  }
  const cycles = collectReferenceCycles(graph);
  if (cycles.length === 0) return;
  const problems = cycles.map((cycle) =>
    formatSolutionReferenceCycle(cycle, options.config?.rootDir),
  );
  if (options.config !== undefined) {
    throw createGeneratedGraphStructuredError({
      config: options.config,
      fallback: 'Circular solution references detected.',
      problems,
    });
  }
  throw new Error(problems.join('\n\n'));
}

function visitSolutionConfig(
  traversal: LeafTraversal,
  configPath: string,
): void {
  if (
    shouldSkipVisit(traversal, configPath) ||
    traversal.visiting.has(configPath)
  )
    return;
  traversal.visiting.add(configPath);
  for (const targetPath of getDirectReferences(traversal, configPath)) {
    visitSolutionConfig(traversal, targetPath);
  }
  traversal.visiting.delete(configPath);
  traversal.visited.add(configPath);
}

function getDirectReferences(
  traversal: LeafTraversal,
  configPath: string,
): string[] {
  return traversal.directReferences.get(configPath) ?? [];
}

function collectSolutionLeaves(options: {
  directReferences: ReadonlyMap<string, string[]>;
  candidates: ReadonlyMap<string, SourceConfigCandidate>;
  solutionPath: string;
}): string[] {
  const traversal: LeafTraversal = {
    ...options,
    leaves: new Set(),
    visited: new Set(),
    visiting: new Set(),
  };
  visitSolutionConfig(traversal, options.solutionPath);
  return [...traversal.leaves].sort(compareCodeUnits);
}

function createTypeState(configPath: string): TypeConfigOwnershipState {
  return {
    configPath,
    evidence: [],
    kind: 'type',
    localOwner: { kind: 'pending' },
    semanticAuthority: createPendingSemanticAuthority(),
  };
}

export function createOwnershipPlan(options: {
  config?: ResolvedLiminaInputs;
  directReferences: ReadonlyMap<string, string[]>;
  candidates: ReadonlyMap<string, SourceConfigCandidate>;
}): CheckerOwnershipPlan {
  assertAcyclicSolutionReferences({
    config: options.config,
    directReferences: options.directReferences,
  });
  const typeConfigs = new Map(
    options.candidates
      .keys()
      .map((configPath) => [configPath, createTypeState(configPath)]),
  );
  const solutions = new Map<string, SolutionOwnershipState>();
  for (const [solutionPath, references] of options.directReferences) {
    solutions.set(solutionPath, {
      configPath: solutionPath,
      directReferencePaths: Object.freeze([...references]),
      kind: 'solution',
      sourceConfigPaths: collectSolutionLeaves({ ...options, solutionPath }),
    });
  }
  return {
    dependencyFacts: [],
    sourceConfigPathsByEntry: new Map(),
    solutions,
    typeConfigs,
  };
}
