import type {
  GovernedSourceUnit,
  PreparedTsconfigGraph,
} from '#core/build-graph/runner';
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

  async validate(
    except: readonly string[] | undefined,
    replay: EpochInputReplay,
  ): Promise<string[]> {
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
    await this.#scope.assertStable(
      except === undefined ? undefined : new Set(except),
      replay,
    );
    for (const path of this.#observations.paths) {
      if (!this.#reported.has(path)) this.#additional.add(path);
    }
    const paths = [...this.#additional];
    for (const path of paths) this.#reported.add(path);
    this.#additional.clear();
    return paths;
  }
}
