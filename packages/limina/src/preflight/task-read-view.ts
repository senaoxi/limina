import type { AnalysisProviderSet } from '#core';
import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import type { AnalysisRun } from '../application/analysis/analysis-run';
import type { ProducerBuildReceipt } from '../core/build-graph/producer-receipt';
import type { LiminaArtifactNamespace } from '../domain/artifacts/namespace';
import type { PreflightGenerationCache } from './cache';
import type { LiminaPreflightManager } from './manager';
import type { MaterializationReceipt } from './types';

export interface TaskReadSnapshot {
  readonly managerId: string;
  readonly snapshotToken: AnalysisRun['snapshotToken'];
  readonly generation: AnalysisRun['generation'];
  readonly providerGeneration: number;
  readonly namespace: LiminaArtifactNamespace;
  readonly producerReceipt: ProducerBuildReceipt | undefined;
  readonly materializationReceipt: MaterializationReceipt | undefined;
}

export type TaskReadViewKind = 'source' | 'graph' | 'proof';

type TaskReadQueries = Pick<
  PreflightGenerationCache,
  | 'checkerEntryProjectRoutes'
  | 'expectedSourceFiles'
  | 'generatedGraph'
  | 'graphProjectRoutes'
  | 'packageOwners'
  | 'sourceGovernance'
  | 'sourceGraphProjectExtensions'
  | 'validatedWorkspaceContext'
  | 'workspaceDependencies'
  | 'workspaceLookup'
  | 'workspacePackages'
>;

interface TaskReadViewOptions {
  readonly snapshot: TaskReadSnapshot;
  readonly task: TaskReadViewKind;
  readonly providers: AnalysisProviderSet;
  readonly peekCachedQuery: (
    query: keyof TaskReadQueries,
  ) => Promise<unknown> | undefined;
  readonly isCurrent: () => boolean;
  readonly release: () => void;
}

export class TaskReadView {
  readonly #materializedGraph: MaterializationReceipt['graph'] | undefined;
  readonly #projectConfigs: AnalysisProviderSet['projectConfigs'];
  readonly #options: TaskReadViewOptions;
  readonly #observations: (boolean | Promise<boolean>)[] = [];
  #reported = false;
  #released = false;
  readonly snapshot: TaskReadSnapshot;

  constructor(options: TaskReadViewOptions) {
    this.snapshot = options.snapshot;
    this.#options = options;
    this.#materializedGraph = options.snapshot.materializationReceipt?.graph;
    this.#projectConfigs = options.providers.projectConfigs;
  }

  observe<K extends keyof TaskReadQueries>(
    query: K,
    actual: Awaited<TaskReadQueries[K]>,
  ): void {
    const expected = this.#options.peekCachedQuery(query);
    this.#observations.push(
      expected !== undefined && isSameResolvedInput(expected, actual),
    );
    if (query === 'generatedGraph' && this.#materializedGraph !== undefined) {
      this.#observations.push(this.#materializedGraph === actual);
    }
  }

  observeProviders(actual: AnalysisProviderSet): void {
    this.#observations.push(actual === this.#options.providers);
  }

  observeProjectConfigs(actual: AnalysisProviderSet['projectConfigs']): void {
    this.#observations.push(actual === this.#projectConfigs);
  }

  isCurrent(): boolean {
    return !this.#released && this.#options.isCurrent();
  }

  compare(isIncomplete = false): void {
    if (this.#reported) return;
    this.#reported = true;
    const purpose = `read-view-${this.#options.task}`;
    if (!this.isCurrent()) {
      shadowComparison(`${purpose}-superseded`, true);
      return;
    }
    if (isIncomplete) {
      shadowComparison(`${purpose}-incomplete`, true);
      return;
    }
    (async () => {
      const matches = await Promise.all(this.#observations);
      shadowComparison(purpose, matches.length > 0 && matches.every(Boolean));
    })();
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#options.release();
  }
}

async function isSameResolvedInput(
  expected: Promise<unknown>,
  actual: unknown,
): Promise<boolean> {
  try {
    return (await expected) === actual;
  } catch {
    return false;
  }
}

export type CaptureTaskReadView = (
  manager: LiminaPreflightManager,
) => TaskReadView | undefined;

export async function withShadowTaskReadView<T>(
  task: TaskReadViewKind,
  run: (capture?: CaptureTaskReadView) => Promise<T>,
): Promise<T> {
  if (workflowMode() !== 'shadow') return run();
  let view: TaskReadView | undefined;
  try {
    return await run((manager) => (view ??= manager.captureTaskReadView(task)));
  } finally {
    view?.compare(true);
    view?.release();
  }
}
