import type { CheckerProjectConfigCache } from '#checkers';
import type { ResolvedLiminaInputs } from '#config/runner';
import {
  prepareGeneratedTsconfigGraph,
  prepareProducerBuildPlan,
  prepareSourceGovernanceGraph,
} from '#core/build-graph/runner';
import { withSourceConfigTextScope } from '#utils/source-config-text';
import { workflowMode } from '#utils/workflow-mode';
import { notifyGraph } from '#utils/workflow-notifications';
import { currentProfile } from '../application/analysis/observability';
import type { LiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { withProjectEvidence } from './analysis-cache/evidence-scope';
import {
  collectionGeneration,
  forkCollectionGeneration,
} from './build-graph/collection-generation';
import type { FrameworkInferenceAmbiguity } from './build-graph/core-collection-run';
import { observeGraphRequest } from './build-graph/graph-profile';
import { clearProducerLockedHandoffs } from './build-graph/producer-handoff';
import type { ProducerBuildReceipt } from './build-graph/producer-receipt';
import { canExcludeSvelteProjects } from './build-graph/svelte-route-precheck';
import type {
  GeneratedTsconfigGraphResult,
  GovernedSourceUnit,
  ObservedCheckerSelection,
  ProducerBuildPlan,
  SourceCheckGraph,
  SourceGovernanceGraph,
} from './build-graph/types';
import { prepareGovernedRuntime } from './facts/governance';
import type { CoreOwnershipProvider } from './facts/ownership';
import type { CoreFactSession } from './facts/session';
import type { ImportAnalysisContext } from './import-analysis/runner';
import type { ProjectDependencyCaches } from './project-dependencies/contracts';
import { createProjectDependencyCaches } from './project-dependencies/runner';
import { mapPromise } from './promise';
import { createWorkspaceSourceBoundaryFromProjects } from './typescript-semantic';
import type { WorkspaceCore } from './workspace';

export class BuildGraphCore {
  readonly #config: ResolvedLiminaInputs;

  readonly #imports: ImportAnalysisContext;

  readonly #projectConfigs: CheckerProjectConfigCache;

  readonly #projectDependencies: ProjectDependencyCaches;

  readonly #workspace: WorkspaceCore;

  readonly #artifactNamespace: LiminaArtifactNamespace;

  readonly #facts: CoreFactSession;

  readonly #ownership: CoreOwnershipProvider;

  #graphPromise: Promise<GeneratedTsconfigGraphResult> | undefined;
  #sourcePromise?: Promise<SourceGovernanceGraph>;
  #producerPromise: Promise<ProducerBuildPlan> | undefined;
  #ownershipConsumer: 'complete' | 'producer-build' | 'source' | undefined;
  #svelteExclusion: Promise<boolean> | undefined;
  #producerReceipt: ProducerBuildReceipt | undefined;

  constructor(options: {
    artifactNamespace: LiminaArtifactNamespace;
    config: ResolvedLiminaInputs;
    facts: CoreFactSession;
    imports: ImportAnalysisContext;
    ownership: CoreOwnershipProvider;
    projectDependencies: ProjectDependencyCaches;
    projectConfigs: CheckerProjectConfigCache;
    workspace: WorkspaceCore;
  }) {
    this.#artifactNamespace = options.artifactNamespace;
    this.#config = options.config;
    this.#facts = options.facts;
    this.#imports = options.imports;
    this.#ownership = options.ownership;
    this.#projectConfigs = options.projectConfigs;
    this.#projectDependencies = options.projectDependencies;
    this.#workspace = options.workspace;
  }

  #forkProjectDependencies(): ProjectDependencyCaches {
    const dependencies = createProjectDependencyCaches(
      this.#projectDependencies.analysisCache,
      this.#projectDependencies.metrics,
      this.#projectDependencies.subscriptionPlan,
    );
    forkCollectionGeneration(this.#projectDependencies, dependencies);
    return dependencies;
  }

  #prepareGraph<T extends SourceCheckGraph>(
    purpose: T['purpose'],
    prepare: (
      config: ResolvedLiminaInputs,
      options: Parameters<typeof prepareGeneratedTsconfigGraph>[1],
    ) => Promise<T>,
  ): Promise<T> {
    const shouldReuseOwnership = this.#ownershipConsumer === undefined;
    if (shouldReuseOwnership) {
      this.#ownershipConsumer = purpose;
      if (purpose === 'complete')
        notifyGraph(
          'buildStart',
          'complete',
          collectionGeneration(this.#projectDependencies),
        );
    }
    const dependencies = shouldReuseOwnership
      ? this.#projectDependencies
      : this.#forkProjectDependencies();
    const workspacePromise = Promise.all([
      this.#workspace.getValidatedContext(),
      this.#workspace.getPathIndex(),
      this.getOwnershipProjection(),
    ]);
    const graphPromise = mapPromise(
      workspacePromise,
      async ([
        workspaceContext,
        workspacePathIndex,
        precomputedCheckerSelection,
      ]) => {
        const profile = currentProfile();
        const graph = await prepare(this.#config, {
          outputBuild: this.#ownership.outputBuild,
          coreAnalysisWork:
            !shouldReuseOwnership || profile === undefined
              ? undefined
              : this.#ownership.getProfileWork(profile),
          precomputedCheckerSelection: shouldReuseOwnership
            ? precomputedCheckerSelection
            : undefined,
          producerBuildReceipt: this.#producerReceipt,
          artifactNamespace: this.#artifactNamespace,
          importAnalysisContext: this.#imports,
          projectDependencyCaches: dependencies,
          projectConfigCache: this.#projectConfigs,
          workspaceContext,
          workspacePathIndex,
        });
        return {
          graph,
          ownership: precomputedCheckerSelection,
          workspacePathIndex,
        };
      },
    );
    return (async () => {
      try {
        const { graph, ownership, workspacePathIndex } = await graphPromise;
        this.#facts.publishWorkspaceSourceBoundary(
          createWorkspaceSourceBoundaryFromProjects(
            graph.governedSources
              .values()
              .flatMap((sources) => sources.values())
              .map((source) => ({
                ...source,
                fileNames: source.ownedFileNames,
              }))
              .toArray(),
            {
              regions: workspacePathIndex,
              sourceConfigCoverage: graph.sourceConfigCoverage,
            },
          ),
        );
        const subscription = this.#facts.getSubscriptionPlan();
        const prepareRuntime = (unit: GovernedSourceUnit) =>
          prepareGovernedRuntime({
            facts: this.#facts,
            ownership,
            importAnalysis: this.#imports,
            unit,
          });
        if (workflowMode() === 'active') {
          if (
            subscription === undefined ||
            subscription.products.includes('runtime-only')
          ) {
            this.#facts.registerGovernedRuntimeLoader((unit) =>
              graph.governedSources
                .get(unit.primaryCheckerName)
                ?.get(unit.configPath) === unit
                ? prepareRuntime(unit)
                : undefined,
            );
          }
        } else if (subscription?.products.includes('runtime-only')) {
          for (const units of graph.governedSources.values()) {
            for (const unit of units.values()) {
              prepareRuntime(unit);
            }
          }
        }
        return graph;
      } finally {
        this.#retainInferenceDiagnostics(dependencies);
        clearProducerLockedHandoffs(dependencies);
      }
    })();
  }

  async #prepareProducers(): Promise<ProducerBuildPlan> {
    const shouldReuseOwnership = this.#ownershipConsumer === undefined;
    if (shouldReuseOwnership) {
      this.#ownershipConsumer = 'producer-build';
      notifyGraph(
        'buildStart',
        'producer-build',
        collectionGeneration(this.#projectDependencies),
      );
      const [
        workspaceContext,
        workspacePathIndex,
        precomputedCheckerSelection,
      ] = await Promise.all([
        this.#workspace.getValidatedContext(),
        this.#workspace.getPathIndex(),
        this.getOwnershipProjection(),
      ]);
      const profile = currentProfile();
      try {
        return await prepareProducerBuildPlan(this.#config, {
          coreAnalysisWork:
            profile === undefined
              ? undefined
              : this.#ownership.getProfileWork(profile),
          precomputedCheckerSelection,
          artifactNamespace: this.#artifactNamespace,
          importAnalysisContext: this.#imports,
          projectConfigCache: this.#projectConfigs,
          projectDependencyCaches: this.#projectDependencies,
          workspaceContext,
          workspacePathIndex,
        });
      } finally {
        this.#retainInferenceDiagnostics(this.#projectDependencies);
      }
    }
    const [workspaceContext, workspacePathIndex] = await Promise.all([
      this.#workspace.getValidatedContext(),
      this.#workspace.getPathIndex(),
    ]);
    const dependencies = this.#forkProjectDependencies();
    try {
      return await prepareProducerBuildPlan(this.#config, {
        artifactNamespace: this.#artifactNamespace,
        importAnalysisContext: this.#imports,
        projectConfigCache: this.#projectConfigs,
        projectDependencyCaches: dependencies,
        workspaceContext,
        workspacePathIndex,
      });
    } finally {
      this.#retainInferenceDiagnostics(dependencies);
    }
  }

  #retainInferenceDiagnostics(caches: ProjectDependencyCaches): void {
    this.#ownership.retainInferenceDiagnostics(caches);
  }

  #requestCoreGraph<T extends SourceCheckGraph | ProducerBuildPlan>(
    purpose: T['purpose'],
    pending: Promise<T> | undefined,
    prepare: () => Promise<T>,
  ): Promise<T> {
    const profile = currentProfile();
    if (profile === undefined || profile.currentProviderRun() !== undefined)
      return pending ?? prepare();
    return observeGraphRequest(
      purpose,
      pending,
      () => {
        const generation = this.#artifactNamespace.generation;
        const providerRun = profile.provider(
          this,
          generation,
          generation,
          'direct-provider',
        );
        return profile.withProviderRun(providerRun, prepare);
      },
      'core',
    );
  }

  getGraph(): Promise<GeneratedTsconfigGraphResult> {
    const request = this.#requestCoreGraph('complete', this.#graphPromise, () =>
      withProjectEvidence(this.#projectDependencies, () =>
        this.#prepareGraph('complete', prepareGeneratedTsconfigGraph),
      ),
    );
    return (this.#graphPromise ??= request);
  }

  getSourceGraph(): Promise<SourceGovernanceGraph> {
    const request = this.#requestCoreGraph('source', this.#sourcePromise, () =>
      withProjectEvidence(this.#projectDependencies, () =>
        this.#prepareGraph('source', prepareSourceGovernanceGraph),
      ),
    );
    return (this.#sourcePromise ??= request);
  }

  useProducerBuildReceipt(receipt: ProducerBuildReceipt): void {
    if (this.#graphPromise !== undefined)
      throw new Error(
        'Cannot replace producer receipt after final graph preparation.',
      );
    this.#producerReceipt = receipt;
  }

  canExcludeSvelteCheckProjects(): Promise<boolean> {
    this.#svelteExclusion ??= withSourceConfigTextScope(async () => {
      const [workspaceContext, workspacePathIndex] = await Promise.all([
        this.#workspace.getValidatedContext(),
        this.#workspace.getPathIndex(),
      ]);
      return canExcludeSvelteProjects({
        config: this.#config,
        activatedRegions: workspacePathIndex,
        workspaceSourceConfigPaths: workspaceContext.sourceConfigPaths,
      });
    });
    return this.#svelteExclusion;
  }

  /**
   * Delegates to CoreOwnershipProvider (Stage B1). Kept as a thin facade for
   * backwards compatibility while BuildGraphCore remains a pure Stage B2 consumer.
   */
  getOwnershipProjection(): Promise<ObservedCheckerSelection> {
    return this.#ownership.getOwnershipProjection();
  }

  hasSvelteCheckProjects(): Promise<boolean> {
    return this.#ownership.hasSvelteCheckProjects();
  }

  getProducerBuildPlan(): Promise<ProducerBuildPlan> {
    const request = this.#requestCoreGraph(
      'producer-build',
      this.#producerPromise,
      () =>
        withProjectEvidence(this.#projectDependencies, () =>
          this.#prepareProducers(),
        ),
    );
    return (this.#producerPromise ??= request);
  }

  getFrameworkInferenceAmbiguities():
    | readonly FrameworkInferenceAmbiguity[]
    | undefined {
    return this.#ownership.getFrameworkInferenceAmbiguities();
  }
}
