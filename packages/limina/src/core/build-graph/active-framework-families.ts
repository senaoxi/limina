import type { CheckerName, ResolvedLiminaInputs } from '#config/runner';
import { withSourceConfigTextScope } from '#utils/source-config-text';
import { AnalysisInputDriftError } from '../analysis-cache/contracts';
import {
  type ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../workspace/validated-context';
import { resolveOwnershipEntries } from './checker-ownership-entries';
import {
  collectOwnershipScopes,
  createCandidateByConfigPath,
  createDirectSolutionReferences,
  createOwnershipPlan,
} from './checker-ownership-graph';
import type {
  CheckerOwnershipPlan,
  SemanticFamily,
} from './checker-ownership-types';
import { resolveSourceConfigAuthorities } from './source-config-authorities';
import type {
  GeneratedTsconfigGraphResult,
  ResolvedCheckerEntrySelection,
} from './types';

export type ActiveFrameworkFamily = Exclude<SemanticFamily, 'typescript'>;

const activeFrameworkFamiliesSet = new Set<SemanticFamily>([
  'astro',
  'svelte',
  'vue',
]);

function isActiveFrameworkFamily(
  family: SemanticFamily | undefined,
): family is ActiveFrameworkFamily {
  return family !== undefined && activeFrameworkFamiliesSet.has(family);
}

export function collectActiveFrameworkFamiliesFromOwnershipPlan(
  plan: Pick<CheckerOwnershipPlan, 'typeConfigs'> | undefined,
): ReadonlySet<ActiveFrameworkFamily> {
  const families = new Set<ActiveFrameworkFamily>();
  if (plan === undefined) return families;
  for (const state of plan.typeConfigs.values()) {
    if (state.semanticAuthorityUnavailable !== undefined) continue;
    const family =
      state.frozenSemanticAuthority?.family ??
      (state.semanticAuthority.kind === 'locked'
        ? state.semanticAuthority.family
        : undefined);
    if (isActiveFrameworkFamily(family)) {
      families.add(family);
    }
  }
  return families;
}

export function collectActiveFrameworkFamiliesFromGraph(
  graph:
    | Pick<GeneratedTsconfigGraphResult, 'governedSources' | 'ownershipPlan'>
    | undefined,
): ReadonlySet<ActiveFrameworkFamily> {
  const families = new Set<ActiveFrameworkFamily>(
    collectActiveFrameworkFamiliesFromOwnershipPlan(graph?.ownershipPlan),
  );
  if (graph?.governedSources instanceof Map) {
    for (const units of graph.governedSources.values()) {
      for (const unit of units.values()) {
        if (isActiveFrameworkFamily(unit.semanticAuthority.family)) {
          families.add(unit.semanticAuthority.family);
        }
      }
    }
  }
  return families;
}

function collectExplicitOwners(
  selections: readonly ResolvedCheckerEntrySelection[],
): Map<string, CheckerName> {
  const owners = new Map<string, CheckerName>();
  for (const { checker, selection } of selections) {
    for (const entryPath of selection.effectiveEntryPaths) {
      if (!owners.has(entryPath)) {
        owners.set(entryPath, checker.name);
      }
    }
  }
  return owners;
}

export async function discoverActiveFrameworkFamilies(options: {
  activatedRegions?: WorkspaceRegionPathIndex;
  config: ResolvedLiminaInputs;
  workspaceContext: ValidatedWorkspaceContext;
}): Promise<ReadonlySet<ActiveFrameworkFamily>> {
  return withSourceConfigTextScope(async () => {
    const activatedRegions =
      options.activatedRegions ??
      new WorkspaceRegionPathIndex(options.workspaceContext);
    const { namedSelections, activeEntryPaths } = await resolveOwnershipEntries(
      {
        config: options.config,
        sourceConfigPaths: options.workspaceContext.sourceConfigPaths,
        packageRootForPath: (configPath) =>
          activatedRegions.findPackageForPath(configPath)?.directory,
      },
    );
    const explicitOwnerByEntryPath = collectExplicitOwners(namedSelections);
    const ignoredProblems: string[] = [];
    const scopes = collectOwnershipScopes({
      activatedRegions,
      config: options.config,
      entryConfigPaths: activeEntryPaths,
      explicitOwnerByEntryPath,
      onInputError: (configPath) => {
        ignoredProblems.push(configPath);
      },
      onProblems: (problems) => {
        ignoredProblems.push(...problems);
      },
    });
    const candidates = createCandidateByConfigPath(scopes);
    const directReferences = createDirectSolutionReferences(scopes);
    try {
      const plan = createOwnershipPlan({
        directReferences,
        candidates,
      });
      resolveSourceConfigAuthorities({
        config: options.config,
        namedSelections,
        plan,
        scopes,
      });
      return collectActiveFrameworkFamiliesFromOwnershipPlan(plan);
    } catch (error) {
      if (error instanceof AnalysisInputDriftError) throw error;
      return new Set<ActiveFrameworkFamily>();
    }
  });
}
