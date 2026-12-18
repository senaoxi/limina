import type {
  GovernedSourceUnit,
  PreparedTsconfigGraph,
} from '#core/build-graph/runner';
import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import {
  type EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import {
  type ExecutionInputScope,
  graphExecutionInputScope,
} from '../core/analysis-cache/execution-inputs';
import { frameworkExecutionInputs } from '../core/analysis-cache/framework-execution-inputs';
import { generatedExecutionInputs } from '../core/analysis-cache/generated-execution-inputs';
import { vueExecutionInputs } from '../core/analysis-cache/vue-execution-inputs';
import { peekGeneratedVueExecutionInputs } from '../core/build-graph/vue-execution-receipt';
import type { ValidateInputsRequest } from './compute-snapshot';
import { addObservedParentDirectories, captureStamps } from './governance-data';

const maxCheckpointsPerScope = 8;

export interface ExecutionInputStampCheckpoint {
  readonly changeVersion: number;
  readonly observationRevision: number;
  readonly stamps: Map<string, string>;
}

export interface ExecutionInputValidationGuard {
  readonly changeVersion: () => number;
  readonly isCurrent: (checkpoint: ExecutionInputStampCheckpoint) => boolean;
  readonly onReuse?: () => void;
  readonly root: string;
}

// A handle owns the selection, never the result of checking it. Each effect
// reads fresh evidence and applies only the current managed-write exceptions.
export class SelectedExecutionInputs {
  readonly #graph: PreparedTsconfigGraph;
  readonly #units: GovernedSourceUnit[] = [];
  readonly #executedConfigs: Set<string>;
  readonly #scope: ExecutionInputScope;
  readonly #observations = new EpochInputs();
  readonly #reported: Set<string>;
  readonly #additional: Set<string>;
  readonly #checkpoints = new Map<string, ExecutionInputStampCheckpoint>();

  constructor(
    graph: PreparedTsconfigGraph,
    request: Extract<ValidateInputsRequest, { mode: 'scope' }>,
  ) {
    if (
      request.mode !== 'scope' ||
      !Array.isArray(request.configs) ||
      !Array.isArray(request.executedConfigs) ||
      !Array.isArray(request.paths)
    )
      throw new Error('Missing execution input selection.');
    this.#graph = graph;
    const configs = new Set(request.configs);
    for (const units of graph.governedSources.values()) {
      for (const unit of units.values()) {
        if (configs.has(unit.configPath)) this.#units.push(unit);
      }
    }
    this.#executedConfigs = new Set(request.executedConfigs);
    this.#reported = new Set(request.paths);
    this.#scope = graphExecutionInputScope(graph, configs, {
      executedConfigs: this.#executedConfigs,
      observations: this.#observations,
      paths: this.#reported,
    });
    this.#additional = this.#scope.paths.difference(this.#reported);
  }

  #syncObservations(): void {
    // Framework observations may grow while other capabilities inspect the
    // same snapshot. append skips only a previously captured exact revision.
    for (const unit of this.#units) {
      if (unit.frameworkCapabilities.length > 0) {
        this.#observations.append(frameworkExecutionInputs(unit));
      }
      if (unit.semanticAuthority.family === 'vue') {
        this.#observations.append(
          vueExecutionInputs(unit.context.vueSemanticIdentity),
        );
      }
    }
    for (const config of this.#executedConfigs) {
      const generated = generatedExecutionInputs(
        this.#graph.dependencyAnalysis,
        config,
      );
      if (generated) this.#observations.append(generated.inputs);
      const vueLeaf = peekGeneratedVueExecutionInputs(this.#graph, config);
      if (vueLeaf) this.#observations.append(vueLeaf);
    }
  }

  #collectTrackedPaths(
    normalizedExcept: ReadonlySet<string> | undefined,
    root: string,
  ): Set<string> {
    const tracked = new Set<string>();
    const add = (rawPath: string) => {
      const normalized = normalizeAbsolutePath(rawPath);
      if (!normalizedExcept?.has(normalized)) tracked.add(normalized);
    };
    for (const file of this.#scope.paths) add(file);
    for (const file of this.#observations.paths) add(file);
    return addObservedParentDirectories(tracked, root);
  }

  #storeCheckpoint(
    key: string,
    checkpoint: ExecutionInputStampCheckpoint,
  ): void {
    if (this.#checkpoints.has(key)) this.#checkpoints.delete(key);
    else if (this.#checkpoints.size >= maxCheckpointsPerScope) {
      const oldest = this.#checkpoints.keys().next().value;
      if (oldest !== undefined) this.#checkpoints.delete(oldest);
    }
    this.#checkpoints.set(key, checkpoint);
  }

  async validate(
    except: readonly string[] | undefined,
    replay: EpochInputReplay,
    guard?: ExecutionInputValidationGuard,
  ): Promise<string[]> {
    this.#syncObservations();
    const observationRevision = this.#observations.revision;
    const exceptSet = except === undefined ? undefined : new Set(except);
    const normalizedExcept =
      except !== undefined && except.length > 0
        ? new Set(except.map((entry) => normalizeAbsolutePath(entry)))
        : undefined;
    const exceptKey =
      normalizedExcept === undefined
        ? ''
        : uniqueCodeUnitSortedStrings([...normalizedExcept]).join('\0');

    if (guard !== undefined && this.#additional.size === 0) {
      const strict = this.#checkpoints.get('');
      if (
        strict?.observationRevision === observationRevision &&
        guard.isCurrent(strict)
      ) {
        guard.onReuse?.();
        return [];
      }
      if (exceptKey !== '') {
        const exact = this.#checkpoints.get(exceptKey);
        if (
          exact?.observationRevision === observationRevision &&
          guard.isCurrent(exact)
        ) {
          guard.onReuse?.();
          return [];
        }
      }
    }

    const beforeVersion = guard?.changeVersion();
    // Capture physical stamps before assertStable so a concurrent write racing
    // behind validation cannot be blessed as matching the previous baseline.
    const candidateStamps =
      guard === undefined
        ? undefined
        : captureStamps(
            this.#collectTrackedPaths(normalizedExcept, guard.root),
          );
    await this.#scope.assertStable(exceptSet, replay);
    if (
      guard !== undefined &&
      beforeVersion !== undefined &&
      candidateStamps !== undefined &&
      this.#observations.revision === observationRevision
    ) {
      this.#storeCheckpoint(exceptKey, {
        changeVersion: beforeVersion,
        observationRevision,
        stamps: candidateStamps,
      });
    }
    for (const path of this.#observations.paths) {
      if (!this.#reported.has(path)) this.#additional.add(path);
    }
    const paths = [...this.#additional];
    for (const path of paths) this.#reported.add(path);
    this.#additional.clear();
    return paths;
  }
}
