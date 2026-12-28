import type { ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import { requestSignal } from '#utils/request-signal';
import { workflowMode } from '#utils/workflow-mode';
import { setImmediate } from 'node:timers/promises';
import { currentDaemonGovernanceCollector } from '../../application/analysis/daemon-governance-profile';
import { currentIncrementalTrace } from '../../application/analysis/incremental-trace';
import { currentProfile } from '../../application/analysis/observability';
import type { DeclarationContextDecision } from '../../domain/analysis/declaration-context';
import { activeProjectBatch } from '../analysis-cache/batch-observation';
import { AnalysisInputDriftError } from '../analysis-cache/contracts';
import { EpochInputReplay } from '../analysis-cache/epoch-inputs';
import { canProject } from '../analysis-cache/resident-projection';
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
  type LockedProjectOptions,
  prepareLockedProject,
  selectLockedProject,
} from './checker-ownership-locked-facts';
import { createActualMembershipIndex } from './checker-ownership-membership';
import {
  type OwnershipFacts,
  publishColoringInputs,
  publishOwnershipFacts,
} from './checker-ownership-pages';
import type {
  CheckerDependencyFact,
  PromotionInput,
  TypeConfigOwnershipState,
} from './checker-ownership-types';
import { coreCollectionRun, coreWorkId } from './core-collection-run';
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
import { projectSchedule } from './project-schedule';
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

function projectOptions(options: {
  base: FactCollectionOptions;
  caches: ReturnType<typeof createProjectDependencyCaches>;
  configPath: string;
  verifiedHandoff?: ProducerLockedProjectHandoff;
}) {
  const state = options.base.discovery.plan.typeConfigs.get(
    options.configPath,
  )!;
  return {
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
  } satisfies LockedProjectOptions;
}

async function verifyLockedProjectHandoff(options: {
  base: FactCollectionOptions;
  caches: ProjectDependencyCaches;
  configPath: string;
  handoff: ProducerHandoffContext;
  replay: EpochInputReplay;
}): Promise<
  | {
      entry: ProducerLockedProjectHandoff;
      context: ReturnType<typeof createAutoProjectSemanticContext>;
    }
  | undefined
> {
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
  return { entry, context };
}

function frozenProjectForCollection(
  input: Parameters<typeof projectOptions>[0],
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
  const shouldProject = canProject(caches.analysisCache);
  const batch = activeProjectBatch();
  batch?.plan(options.discovery, caches.analysisCache);
  const schedule = projectSchedule(options, configs, Boolean(handoff));
  const pending = new Map<string, () => ProjectFacts>();
  const ready = new Map<string, ProjectFacts>();
  const trace = currentIncrementalTrace();
  const collector = currentDaemonGovernanceCollector();
  for (const configPath of schedule.inspection) {
    const inspectedAt = trace?.now();
    const selectStartUs = collector?.now();
    let decision: 'adopt' | 'handoff' | 'pending' | 'failed' = 'failed';
    try {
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
      const state = options.discovery.plan.typeConfigs.get(configPath)!;
      const work = { caches, state, membership: options.membership };
      const input = {
        base: options,
        caches,
        configPath,
        verifiedHandoff: verifiedHandoff?.entry,
      };
      try {
        const current =
          state.semanticAuthority.kind === 'locked' &&
          state.semanticAuthorityUnavailable === undefined &&
          (verifiedHandoff ||
            (!schedule.dirty.has(configPath) &&
              !batch?.requiresWork(configPath)))
            ? selectLockedProject(projectOptions(input), verifiedHandoff)
            : undefined;
        if (current) {
          const adopted = adoptIndependentCoreWork(
            { ...work, collect: current },
            verifiedHandoff ? 'handoff' : 'reused',
          );
          ready.set(configPath, adopted);
          if (trace && !adopted.failures?.length)
            decision = verifiedHandoff ? 'handoff' : 'adopt';
        } else {
          decision = 'pending';
          pending.set(configPath, () =>
            collectIndependentCoreWork({
              ...work,
              collect: () =>
                collectLockedProjectFacts(
                  prepareLockedProject(projectOptions(input)),
                ),
            }),
          );
        }
      } catch (error) {
        if (error instanceof AnalysisInputDriftError) throw error;
        pending.set(configPath, () =>
          collectIndependentCoreWork({
            ...work,
            collect: () => {
              throw error;
            },
          }),
        );
      }
    } finally {
      if (collector !== undefined && selectStartUs !== undefined) {
        collector.recordProjectSemanticInterval(configPath, [
          selectStartUs,
          Math.max(selectStartUs, collector.now()),
        ]);
      }
      trace?.emit({
        kind: 'core-select',
        config: trace.path(configPath),
        decision,
        scheduleDirty: schedule.dirty.has(configPath),
        durationUs: trace.elapsed(inspectedAt),
      });
    }
    if (!(batch && ready.has(configPath))) {
      continue;
    }

    await setImmediate();
    requestSignal()?.throwIfAborted();
  }
  const observer = currentProfile();
  observer?.metric(
    'graph.locked-projects.pending',
    observer.currentScope,
    'calls',
    pending.size,
  );
  for (const configPath of schedule.order) {
    requestSignal()?.throwIfAborted();
    const run = pending.get(configPath);
    if (!run) continue;
    if (trace || collector) {
      const collectedAt = trace?.now();
      const collectStartUs = collector?.now();
      let outcome: 'completed' | 'unavailable' | 'failed' | 'drift' = 'failed';
      try {
        ready.set(configPath, run());
        const item = caches.coreCollectionRun?.work.get(
          coreWorkId(configPath, 'locked'),
        );
        if (item?.eligibility === 'unavailable') outcome = 'unavailable';
        else if (item?.execution === 'completed') outcome = 'completed';
      } catch (error) {
        if (error instanceof AnalysisInputDriftError) outcome = 'drift';
        throw error;
      } finally {
        if (collector !== undefined && collectStartUs !== undefined) {
          collector.recordProjectSemanticInterval(configPath, [
            collectStartUs,
            Math.max(collectStartUs, collector.now()),
          ]);
        }
        trace?.emit({
          kind: 'core-collect',
          config: trace.path(configPath),
          outcome,
          durationUs: trace.elapsed(collectedAt),
        });
      }
    } else ready.set(configPath, run());
    batch?.collected(configPath);
    if (workflowMode() !== 'active') continue;
    await setImmediate();
    requestSignal()?.throwIfAborted();
  }
  if (batch && configs.length === 0) {
    await setImmediate();
    requestSignal()?.throwIfAborted();
  }
  // A queue can change execution order. Keep diagnostics and generated edges
  // in canonical configuration order regardless of the admission path.
  for (const configPath of configs) {
    const collected = ready.get(configPath)!;
    declarationContexts.push(...(collected.declarationContexts ?? []));
    failures.push(...(collected.failures ?? []));
    if (shouldProject)
      publishColoringInputs(
        options.discovery.plan,
        configPath,
        collected.facts,
        options.membership,
      );
    facts.push(...collected.facts);
    pages.push({ facts: collected.facts, readFacts: collected.readFacts });
    if (collected.promotionInputs)
      promotionInputs?.push(...collected.promotionInputs);
    problems.push(...collected.problems);
  }
  problems.push(
    ...collectCanonicalOwnerProblems(facts, options.config.rootDir),
  );
  if (problems.length === 0 && failures.length === 0)
    schedule.commit?.(ready, pending);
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
