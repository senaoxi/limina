import type { CheckerProjectConfigCache } from '#checkers';
import type { ResolvedLiminaInputs } from '#config/runner';
import { withSourceConfigTextScope } from '#utils/source-config-text';
import { workflowMode } from '#utils/workflow-mode';
import {
  type AnalysisObserver,
  currentProfile,
} from '../../application/analysis/observability';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { withProjectEvidence } from '../analysis-cache/evidence-scope';
import { prepareCheckerOwnership } from '../build-graph/checker-ownership-resolution';
import {
  beginCoreCollection,
  type FrameworkInferenceAmbiguity,
  readFrameworkInferenceAmbiguities,
} from '../build-graph/core-collection-run';
import type { OutputBuildRequest } from '../build-graph/prepare-state';
import type {
  CoreAnalysisPhaseObserver,
  ObservedCheckerSelection,
} from '../build-graph/types';
import type { ImportAnalysisContext } from '../import-analysis/runner';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import { createWorkspaceSourceBoundaryFromProjects } from '../typescript-semantic';
import type { WorkspaceCore } from '../workspace';
import type { CoreFactSession } from './session';

/**
 * Provider-generation-scoped Stage B1 Ownership Finalization provider.
 * Owns Checker Ownership, Vue Promotion, Semantic Authority Freeze, and
 * WorkspaceSourceBoundary publication independently of Stage B2 (BuildGraphCore).
 */
export class CoreOwnershipProvider {
  readonly #config: ResolvedLiminaInputs;
  readonly #facts: CoreFactSession;
  readonly #imports: ImportAnalysisContext;
  readonly #projectConfigs: CheckerProjectConfigCache;
  readonly #projectDependencies: ProjectDependencyCaches;
  readonly #workspace: WorkspaceCore;

  #ownershipPromise: Promise<ObservedCheckerSelection> | undefined;
  #svelteProjectsPromise: Promise<boolean> | undefined;
  #frameworkInferenceAmbiguities:
    | readonly FrameworkInferenceAmbiguity[]
    | undefined;
  readonly #profileWork = new WeakMap<AnalysisObserver, string>();

  readonly outputBuild?: OutputBuildRequest;

  constructor(options: {
    outputBuildTarget?: string;
    config: ResolvedLiminaInputs;
    facts: CoreFactSession;
    imports: ImportAnalysisContext;
    projectConfigs: CheckerProjectConfigCache;
    projectDependencies: ProjectDependencyCaches;
    workspace: WorkspaceCore;
  }) {
    if (options.outputBuildTarget !== undefined)
      this.outputBuild = {
        sourceConfigPath: options.outputBuildTarget,
        diagnostics: new Map(),
      };
    this.#config = options.config;
    this.#facts = options.facts;
    this.#imports = options.imports;
    this.#projectConfigs = options.projectConfigs;
    this.#projectDependencies = options.projectDependencies;
    this.#workspace = options.workspace;
  }

  getOwnershipProjection(options?: {
    onPhase?: CoreAnalysisPhaseObserver;
  }): Promise<ObservedCheckerSelection> {
    this.#ownershipPromise ??= withSourceConfigTextScope(async () => {
      const execute = async () => {
        const [workspaceContext, workspacePathIndex] = await Promise.all([
          this.#workspace.getValidatedContext(),
          this.#workspace.getPathIndex(),
        ]);
        beginCoreCollection(this.#projectDependencies);
        try {
          const inputs = new EpochInputs(
            workflowMode() === 'active'
              ? this.#projectDependencies.analysisCache?.inputs
              : undefined,
          );
          const resolution = await inputs.collect(() =>
            prepareCheckerOwnership({
              buildOutputDiagnostics: this.outputBuild?.diagnostics,
              activatedRegions: workspacePathIndex,
              config: this.#config,
              importAnalysisContext: this.#imports,
              onPhase: options?.onPhase,
              projectConfigCache: this.#projectConfigs,
              projectDependencyCaches: this.#projectDependencies,
              workspaceSourceConfigPaths: workspaceContext.sourceConfigPaths,
            }),
          );
          if (!this.#facts.hasWorkspaceSourceBoundary()) {
            this.#facts.publishWorkspaceSourceBoundary(
              this.#projectDependencies.lockedWorkspaceSourceBoundary ??
                createWorkspaceSourceBoundaryFromProjects(
                  resolution.frozenProjectsByConfigPath
                    .values()
                    .map((frozen) => frozen.project)
                    .toArray(),
                  { regions: workspacePathIndex },
                ),
            );
          }
          if (workflowMode() === 'active') inputs.compact();
          return { ...resolution, inputs };
        } finally {
          this.retainInferenceDiagnostics(this.#projectDependencies);
        }
      };
      const profile = currentProfile();
      const prepare = () =>
        withProjectEvidence(this.#projectDependencies, execute);
      if (profile === undefined) return prepare();
      const work = profile.start('core.analyze');
      this.#profileWork.set(profile, work);
      return profile.inWork(work, async () => {
        try {
          const resolution = await prepare();
          profile.finish(work, 'computed');
          return resolution;
        } catch (error) {
          profile.fail(work, error, 'core-analysis-failed');
          throw error;
        }
      });
    });
    return this.#ownershipPromise;
  }

  getProfileWork(observer: AnalysisObserver): string | undefined {
    return this.#profileWork.get(observer);
  }

  hasSvelteCheckProjects(): Promise<boolean> {
    this.#svelteProjectsPromise ??= (async () => {
      const resolution = await this.getOwnershipProjection();
      return resolution.selections.some(
        ({ checker }) => checker.name === 'svelte-check',
      );
    })();
    return this.#svelteProjectsPromise;
  }

  retainInferenceDiagnostics(caches: ProjectDependencyCaches): void {
    const ambiguities = readFrameworkInferenceAmbiguities(caches);
    if (ambiguities !== undefined) {
      this.#frameworkInferenceAmbiguities = ambiguities;
    }
  }

  getFrameworkInferenceAmbiguities():
    | readonly FrameworkInferenceAmbiguity[]
    | undefined {
    return this.#frameworkInferenceAmbiguities;
  }
}
