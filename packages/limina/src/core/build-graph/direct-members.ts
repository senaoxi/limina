import type { CheckerProjectConfigCache } from '#checkers';
import type { CheckerName, ResolvedLiminaConfig } from '#config/runner';
import { isDefaultTsconfigPath } from '#core/tsconfig/actions';
import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { withSourceConfigTextScope } from '#utils/source-config-text';
import { vueCompilerPathPolicy } from '../../checker/vue-semantic-identity';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import { deriveCompilerCoverage } from '../typescript-semantic/compiler-coverage';
import { nativeCompilerPathPolicy } from '../typescript-semantic/compiler-path-key';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../workspace/validated-context';
import {
  type CheckerOwnershipDiscovery,
  discoverCheckerOwnership,
} from './checker-ownership-discovery';
import { assertOwnershipPhase } from './checker-ownership-evidence';
import type {
  CheckerOwnershipPlan,
  SemanticFamily,
} from './checker-ownership-types';
import { createDeclarationContextPolicy } from './declaration-context-policy';
import type { GeneratedTsconfigGraphResult } from './types';

export interface DirectProjectMembers {
  readonly checker: CheckerName;
  readonly configPath: string;
  readonly entries: readonly string[];
  readonly family: SemanticFamily;
  readonly files: readonly string[];
}

function reverseEntries(plan: CheckerOwnershipPlan) {
  const entries = new Map<string, string[]>();
  for (const [entry, sources] of plan.sourceConfigPathsByEntry) {
    if (!isDefaultTsconfigPath(entry)) continue;
    for (const source of sources) {
      const paths = entries.get(source) ?? [];
      paths.push(entry);
      entries.set(source, paths);
    }
  }
  return (source: string) =>
    uniqueCodeUnitSortedStrings(entries.get(source) ?? []);
}

function assertDirectInputs(
  config: ResolvedLiminaConfig,
  discovery: CheckerOwnershipDiscovery,
  regions: WorkspaceRegionPathIndex,
): void {
  const {
    plan,
    sourceConfigCoverage: coverage,
    frozenProjectsByConfigPath: projects,
  } = discovery;
  const fallback = 'Cannot establish Checker inputs.';
  assertOwnershipPhase({
    config,
    fallback,
    problems: discovery.collectionProblems ?? [],
  });
  if (discovery.collectionInputFailure) throw discovery.collectionInputFailure;
  const failures = discovery.preparationFailures?.values() ?? [];
  for (const error of failures) throw error;
  if (!coverage || coverage.universe.discovery === 'open')
    throw new Error(fallback);
  const diagnostics = new Set<string>();
  const policy = createDeclarationContextPolicy({
    config,
    coverage,
    units: plan.typeConfigs.keys(),
    inRegion: (file) => regions.isSourceConfigPath(file),
  });
  for (const [file, state] of plan.typeConfigs) {
    const frozen = projects.get(file);
    if (!frozen || state.semanticAuthorityUnavailable) {
      diagnostics.add(
        `${file}: ${state.semanticAuthorityUnavailable ?? fallback}`,
      );
      continue;
    }
    const vue = frozen.project.context.vueSemanticIdentity;
    const { key } = vue
      ? vueCompilerPathPolicy(vue)
      : nativeCompilerPathPolicy();
    const issues = policy.problems.get(file) ?? [];
    for (const issue of issues) diagnostics.add(issue);
    for (const issue of policy.choiceDiagnostics(file, key))
      diagnostics.add(issue);
    const roots = policy.declarationRoots(file) ?? [];
    for (const root of roots) {
      const proof = deriveCompilerCoverage(coverage, root, key);
      const selection = policy.select(file, proof, key, diagnostics);
      if ('reason' in selection)
        diagnostics.add(`${file}: ${root.lexicalPath}: ${selection.reason}`);
    }
  }
  assertOwnershipPhase({ config, fallback, problems: [...diagnostics] });
}

function fromGraph(
  graph: GeneratedTsconfigGraphResult,
  plan: CheckerOwnershipPlan,
) {
  const entries = reverseEntries(plan);
  const projects: DirectProjectMembers[] = [];
  for (const units of graph.governedSources.values()) {
    for (const unit of units.values()) {
      projects.push({
        checker: unit.primaryCheckerName,
        configPath: unit.configPath,
        entries: entries(unit.configPath),
        family: unit.semanticAuthority.family,
        files: unit.ownedFileNames,
      });
    }
  }
  return projects;
}

/**
Stop at frozen direct inputs. No Program, dependency collection or generated references.
*/
export async function collectDirectMembers(input: {
  config: ResolvedLiminaConfig;
  context: ValidatedWorkspaceContext;
  cache?: NativeAnalysisCache;
  regions: WorkspaceRegionPathIndex;
  projectConfigCache?: CheckerProjectConfigCache;
  graph?: GeneratedTsconfigGraphResult;
}): Promise<readonly DirectProjectMembers[]> {
  const { config, graph, regions } = input;
  if (
    graph?.purpose === 'complete' &&
    graph.ownershipPlan &&
    graph.governedSources
  )
    return fromGraph(graph, graph.ownershipPlan);
  return withSourceConfigTextScope(async () => {
    const discovery = await discoverCheckerOwnership({
      activatedRegions: regions,
      cache: input.cache,
      config,
      projectConfigCache: input.projectConfigCache,
      workspaceSourceConfigPaths: input.context.sourceConfigPaths,
    });
    assertDirectInputs(config, discovery, regions);
    const entries = reverseEntries(discovery.plan);
    const checkerByFamily = {
      typescript: discovery.autoChecker,
      vue: 'vue-tsc',
      svelte: 'svelte-check',
      astro: 'astro',
    } as const;
    return Array.from(
      discovery.frozenProjectsByConfigPath,
      ([configPath, { authority, project }]) => ({
        checker:
          discovery.plan.typeConfigs.get(configPath)?.authoritativeOwner ??
          checkerByFamily[authority.family],
        configPath,
        entries: entries(configPath),
        family: authority.family,
        files: project.fileNames,
      }),
    );
  });
}
