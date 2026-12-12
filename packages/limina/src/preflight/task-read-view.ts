import type { AnalysisProviderSet } from '#core';
import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import type { AnalysisRun } from '../application/analysis/analysis-run';
import {
  type EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import type { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import type { ProducerBuildReceipt } from '../core/build-graph/producer-receipt';
import type { LiminaArtifactNamespace } from '../domain/artifacts/namespace';
import type { PreflightGenerationCache } from './cache';
import type { LiminaPreflightManager } from './manager';
import type { PreflightReadQueries } from './read-queries';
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
  readonly queries: PreflightReadQueries | undefined;
  readonly analysisCache: NativeAnalysisCache | undefined;
  readonly assertConfigurationStable: () => void;
  readonly peekCachedQuery: (
    query: keyof TaskReadQueries,
  ) => Promise<unknown> | undefined;
  readonly isCurrent: () => boolean;
  readonly release: () => void;
}

export class TaskReadView {
  readonly #inputs: EpochInputs;
  readonly #materializedGraph: MaterializationReceipt['graph'] | undefined;
  readonly #projectConfigs: AnalysisProviderSet['projectConfigs'];
  readonly #options: TaskReadViewOptions;
  readonly #observations: (boolean | Promise<boolean>)[] = [];
  #reported = false;
  #released = false;
  readonly queries: PreflightReadQueries | undefined;
  readonly snapshot: TaskReadSnapshot;

  constructor(options: TaskReadViewOptions) {
    this.snapshot = options.snapshot;
    this.#options = options;
    this.queries = options.queries;
    this.#inputs = new EpochInputs(options.analysisCache?.inputs);
    this.#materializedGraph = options.snapshot.materializationReceipt?.graph;
    this.#projectConfigs = options.providers.projectConfigs;
  }

  observe<K extends keyof TaskReadQueries>(
    query: K,
    actual: Awaited<TaskReadQueries[K]>,
  ): void {
    if (this.queries !== undefined) return;
    const expected = this.#options.peekCachedQuery(query);
    this.#observations.push(
      expected !== undefined && isSameResolvedInput(expected, actual),
    );
    if (query === 'generatedGraph' && this.#materializedGraph !== undefined) {
      this.#observations.push(this.#materializedGraph === actual);
    }
  }

  observeProviders(actual: AnalysisProviderSet): void {
    if (this.queries !== undefined) return;
    this.#observations.push(actual === this.#options.providers);
  }

  observeProjectConfigs(actual: AnalysisProviderSet['projectConfigs']): void {
    if (this.queries !== undefined) return;
    this.#observations.push(actual === this.#projectConfigs);
  }

  isCurrent(): boolean {
    return !this.#released && this.#options.isCurrent();
  }

  get projectConfigs(): AnalysisProviderSet['projectConfigs'] {
    return this.#projectConfigs;
  }

  get publicationGuard(): (() => void) | undefined {
    return this.queries === undefined ? undefined : () => this.assertCurrent();
  }

  assertCurrent(): void {
    if (this.queries === undefined) return;
    if (!this.isCurrent())
      throw new Error('Task input view changed. Rerun the command.');
    this.#options.assertConfigurationStable();
  }

  verifiedContentDigest(file: string, stamp: string): string | undefined {
    return this.#options.analysisCache?.inputs.verifiedContentDigest(
      file,
      stamp,
    );
  }

  runWithInputs<T>(operation: () => T): T {
    if (this.queries === undefined) return operation();
    this.assertCurrent();
    return this.#inputs.run(operation);
  }

  async commitInputs(): Promise<void> {
    if (this.queries === undefined) return;
    this.assertCurrent();
    this.#options.analysisCache?.epoch.append(this.#inputs);
    // Appending captured observations is synchronous. Keep the guard after
    // replay without repeating the pre-append guard on the same stack.
    await this.#inputs.assertStable();
    this.assertCurrent();
  }

  async assertInputsStable(replay?: EpochInputReplay): Promise<void> {
    this.assertCurrent();
    await this.#inputs.assertStable(undefined, replay);
    this.assertCurrent();
  }

  compare(isIncomplete = false): void {
    if (this.queries !== undefined || this.#reported) return;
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

export async function withTaskReadView<T>(
  task: TaskReadViewKind,
  run: (capture?: CaptureTaskReadView) => Promise<T>,
): Promise<T> {
  if (workflowMode() === 'legacy') return run();
  let view: TaskReadView | undefined;
  try {
    return await run((manager) => {
      view ??= manager.captureTaskReadView(task);
      if (view === undefined && workflowMode() === 'active')
        throw new Error('Preflight manager has been disposed.');
      return view;
    });
  } finally {
    view?.compare(true);
    view?.release();
  }
}
