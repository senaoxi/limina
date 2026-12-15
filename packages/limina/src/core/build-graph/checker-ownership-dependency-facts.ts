import type { ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import { setImmediate } from 'node:timers/promises';
import { currentProfile } from '../../application/analysis/observability';
import type { DeclarationContextDecision } from '../../domain/analysis/declaration-context';
import { AnalysisInputDriftError } from '../analysis-cache/contracts';
import { EpochInputReplay } from '../analysis-cache/epoch-inputs';
import type { ImportAnalysisContext } from '../import-analysis/runner';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import {
  createAutoProjectSemanticContext,
  createProjectDependencyCaches,
} from '../project-dependencies/runner';
import {
  createWorkspaceSourceBoundaryFromProjects,
  type WorkspaceSourceBoundary,
} from '../typescript-semantic';
import type { CheckerOwnershipDiscovery } from './checker-ownership-discovery';
import {
  collectLockedProjectFacts,
  prepareLockedProject,
  resumeLockedProjectFacts,
} from './checker-ownership-locked-facts';
import { createActualMembershipIndex } from './checker-ownership-membership';
import {
  type OwnershipFacts,
  publishOwnershipFacts,
} from './checker-ownership-pages';
import type {
  CheckerDependencyFact,
  PromotionInput,
  TypeConfigOwnershipState,
} from './checker-ownership-types';
import { coreCollectionRun } from './core-collection-run';
import { createDeclarationContextPolicy } from './declaration-context-policy';
import type { FileOwnerLookup } from './file-owner-lookup';
import { sourceProjectToolchain } from './framework-source-authority';
import {
  adoptIndependentCoreWork,
  collectIndependentCoreWork,
} from './independent-core-work';
import {
  activeProducerHandoff,
  computeLockedHandoffKey,
  type ProducerHandoffContext,
  type ProducerLockedProjectHandoff,
} from './producer-handoff';
import { captureSourceWorkRequirements } from './source-completeness-seal';

interface FactCollectionOptions {
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  importAnalysis: ImportAnalysisContext;
  membership: FileOwnerLookup;
  projectDependencyCaches: ProjectDependencyCaches;
  workspaceSourceBoundary: WorkspaceSourceBoundary;
}

interface ProjectFacts extends OwnershipFacts {
  declarationContexts?: DeclarationContextDecision[];
  failures?: string[];
  problems: string[];
  promotionInputs?: PromotionInput[];
}

function prepareProject(options: {
  base: FactCollectionOptions;
  caches: ReturnType<typeof createProjectDependencyCaches>;
  configPath: string;
  verifiedHandoff?: ProducerLockedProjectHandoff;
}) {
  const state = options.base.discovery.plan.typeConfigs.get(
    options.configPath,
  )!;
  return prepareLockedProject({
    caches: options.caches,
    discovery: options.base.discovery,
    config: options.base.config,
    importAnalysis: options.base.importAnalysis,
    project: frozenProjectForCollection(options).project,
    state: state as TypeConfigOwnershipState & {
      semanticAuthority: Extract<
        TypeConfigOwnershipState['semanticAuthority'],
        { kind: 'locked' }
      >;
    },
    verifiedHandoff: options.verifiedHandoff,
    workspaceSourceBoundary: options.base.workspaceSourceBoundary,
  });
}

async function verifyLockedProjectHandoff(options: {
  base: FactCollectionOptions;
  caches: ProjectDependencyCaches;
  configPath: string;
  handoff: ProducerHandoffContext;
  replay: EpochInputReplay;
}): Promise<ProducerLockedProjectHandoff | undefined> {
  const entry = options.handoff.lockedProjects.get(options.configPath);
  if (entry === undefined) return undefined;
  const state = options.base.discovery.plan.typeConfigs.get(options.configPath);
  if (
    state === undefined ||
    state.semanticAuthorityUnavailable !== undefined ||
    state.semanticAuthority.kind !== 'locked' ||
    state.semanticAuthority.family === 'typescript'
  )
    return undefined;
  if (
    state.semanticAuthority.family === 'vue' &&
    !options.handoff.canReuseVueLocked
  )
    return undefined;
  if (options.base.discovery.preparationFailures?.has(options.configPath))
    return undefined;
  const frozen = options.base.discovery.frozenProjectsByConfigPath.get(
    options.configPath,
  );
  if (frozen === undefined || frozen.project.virtualFiles?.size)
    return undefined;
  const context = createAutoProjectSemanticContext({
    authority: state.semanticAuthority,
    project: frozen.project,
    workspaceSourceBoundary: options.base.workspaceSourceBoundary,
  });
  const key = computeLockedHandoffKey({
    context,
    project: frozen.project,
    coverageVersion: options.caches.sourceConfigCoverage?.inputVersion,
    frameworkToolchain: sourceProjectToolchain(frozen.project),
  });
  if (entry.key !== key) return undefined;
  try {
    await entry.reads.assertStable(undefined, options.replay);
    if (entry.vueExecutionInputs !== undefined)
      await entry.vueExecutionInputs.assertStable(undefined, options.replay);
  } catch (error) {
    if (error instanceof AnalysisInputDriftError) return undefined;
    throw error;
  }
  return entry;
}

function frozenProjectForCollection(
  input: Parameters<typeof prepareProject>[0],
) {
  const configPath = input.configPath;
  if (input.base.discovery.preparationFailures?.has(configPath))
    throw input.base.discovery.preparationFailures.get(configPath);
  const frozen =
    input.base.discovery.frozenProjectsByConfigPath.get(configPath);
  if (frozen === undefined)
    throw new Error(`Missing frozen semantic project for ${configPath}.`);
  return frozen;
}

async function collectAllProjectFacts(
  options: FactCollectionOptions,
): Promise<ProjectFacts> {
  const declarationContexts: NonNullable<ProjectFacts['declarationContexts']> =
    [];
  const failures: string[] = [];
  const facts: CheckerDependencyFact[] = [];
  const pages: OwnershipFacts[] = [];
  const problems: string[] = [];
  const promotionInputs =
    workflowMode() === 'active' ? ([] as PromotionInput[]) : undefined;
  const configs = options.discovery.plan.typeConfigs
    .keys()
    .toArray()
    .sort(compareCodeUnits);
  const caches = options.projectDependencyCaches;
  const handoff = activeProducerHandoff(caches);
  const handoffReplay =
    handoff === undefined
      ? undefined
      : (caches.analysisCache?.configReads.replay() ?? new EpochInputReplay());
  for (const configPath of configs) {
    const verifiedHandoff =
      handoff === undefined
        ? undefined
        : await verifyLockedProjectHandoff({
            base: options,
            caches,
            configPath,
            handoff,
            replay: handoffReplay!,
          });
    const collected = collectIndependentProjectFacts({
      base: options,
      caches,
      configPath,
      verifiedHandoff,
    });
    if (workflowMode() === 'active') await setImmediate();
    declarationContexts.push(...(collected.declarationContexts ?? []));
    failures.push(...(collected.failures ?? []));
    facts.push(...collected.facts);
    pages.push({ facts: collected.facts, readFacts: collected.readFacts });
    if (collected.promotionInputs)
      promotionInputs?.push(...collected.promotionInputs);
    problems.push(...collected.problems);
  }
  problems.push(
    ...collectCanonicalOwnerProblems(facts, options.config.rootDir),
  );
  const readFacts = pages.some((page) => page.readFacts !== undefined)
    ? () => pages.flatMap((page) => page.readFacts?.() ?? page.facts)
    : undefined;
  return {
    facts,
    readFacts,
    problems,
    failures,
    declarationContexts,
    promotionInputs,
  };
}

function collectCanonicalOwnerProblems(
  facts: readonly CheckerDependencyFact[],
  rootDirectory: string,
): string[] {
  const problems = new Set<string>();
  for (const fact of facts) {
    const coverage = fact.nativeEvidence?.coverage;
    if (
      coverage?.state !== 'ambiguous' ||
      isDeclarationFile(coverage.target.lexicalPath)
    )
      continue;
    problems.add(
      [
        'Ambiguous compiler input ownership:',
        `  compiler target: ${toRelativePath(rootDirectory, coverage.target.lexicalPath)}`,
        '  actual owning configs:',
        ...coverage.members.map(
          (member) => `    - ${toRelativePath(rootDirectory, member.configId)}`,
        ),
        '  reason: an implementation input must identify exactly one owning config.',
      ].join('\n'),
    );
  }
  return [...problems];
}

function collectIndependentProjectFacts(
  input: Parameters<typeof prepareProject>[0],
): ProjectFacts {
  const { base, caches, configPath } = input;
  const state = base.discovery.plan.typeConfigs.get(configPath)!;
  const work = { caches, state, membership: base.membership };
  if (
    state.semanticAuthority.kind !== 'locked' ||
    state.semanticAuthorityUnavailable !== undefined
  ) {
    return collectIndependentCoreWork({
      ...work,
      collect: () => collectLockedProjectFacts(prepareProject(input)),
    });
  }
  let prepared: ReturnType<typeof prepareProject>;
  let accepted;
  try {
    prepared = prepareProject(input);
    accepted = input.verifiedHandoff ?? prepared.resident?.resume();
  } catch (error) {
    return collectIndependentCoreWork({
      ...work,
      collect: () => {
        throw error;
      },
    });
  }
  if (accepted) {
    const current = accepted;
    return adoptIndependentCoreWork(
      {
        ...work,
        collect: () => resumeLockedProjectFacts(prepared, current),
      },
      input.verifiedHandoff ? 'handoff' : 'reused',
    );
  }
  return collectIndependentCoreWork({
    ...work,
    collect: () => collectLockedProjectFacts(prepared),
  });
}

export async function collectCheckerDependencyFacts(options: {
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  importAnalysis: ImportAnalysisContext;
  projectDependencyCaches?: ProjectDependencyCaches;
}): Promise<string[]> {
  const projects = options.discovery.projectByConfigPath;
  const membership = createActualMembershipIndex(projects);
  const workspaceSourceBoundary = createWorkspaceSourceBoundaryFromProjects(
    projects.values(),
    options.discovery.activatedRegions
      ? {
          membership,
          isWorkspaceFile: (file) =>
            options.discovery.activatedRegions!.findPackageForPath(file) !==
            null,
        }
      : undefined,
    options.discovery.sourceConfigCoverage,
  );
  const caches =
    options.projectDependencyCaches ?? createProjectDependencyCaches();
  caches.lockedWorkspaceSourceBoundary = workspaceSourceBoundary;
  caches.sourceConfigCoverage = options.discovery.sourceConfigCoverage;
  const regions = options.discovery.activatedRegions;
  if (regions && caches.sourceConfigCoverage)
    caches.declarationContextPolicy = createDeclarationContextPolicy({
      config: options.config,
      coverage: caches.sourceConfigCoverage,
      units: options.discovery.plan.typeConfigs.keys(),
      inRegion: (path) => regions.isSourceConfigPath(path),
    });
  caches.supplementalAssessments = [];
  captureSourceWorkRequirements(caches, options.discovery.plan);
  const profile = currentProfile();
  const start = profile?.now();
  const collected = await collectAllProjectFacts({
    ...options,
    membership: workspaceSourceBoundary.governance!.membership,
    projectDependencyCaches: caches,
    workspaceSourceBoundary,
  });
  if (profile && start !== undefined)
    profile.metric(
      'graph.locked-projects.elapsed',
      profile.currentScope,
      'us',
      profile.now() - start,
    );
  publishOwnershipFacts(options.discovery.plan, collected);
  if (collected.promotionInputs)
    options.discovery.plan.promotionInputs = collected.promotionInputs;
  options.discovery.plan.dependencyFactPhase = 'locked';
  options.discovery.plan.declarationContexts = collected.declarationContexts;
  coreCollectionRun(caches).declarationContexts = collected.declarationContexts;
  return collected.problems;
}
