import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AnalysisMetricMeasurement } from '../../application/analysis/analysis-run';
import {
  AnalysisObserver,
  runWithProfile,
} from '../../application/analysis/observability';
import { loadConfig } from '../../config/loader';
import type { LiminaConfigLoader } from '../../config/root-types';
import { isRunGraphCheckImpl } from '../../graph-check/runner';
import { createPreflightGenerationController } from '../../preflight/generation';
import { LiminaPreflightManager } from '../../preflight/manager';
import { toPortablePath } from './path';

export {
  AnalysisObserver,
  runWithProfile,
} from '../../application/analysis/observability';
export { loadConfig } from '../../config/loader';
export {
  isRunGraphCheckImpl,
  runGraphExportImpl,
} from '../../graph-check/runner';
export { createPreflightGenerationController } from '../../preflight/generation';
export { LiminaPreflightManager } from '../../preflight/manager';
export { ensureBuilt } from '../../typecheck/checker/build-runner';
export { createDefaultRunner } from '../../typecheck/targets';

export interface FullCacheRunOptions {
  cache?: boolean | 'read-only';
  check?: boolean;
  deferPublish?: boolean;
  force?: boolean;
  materialize?: boolean;
  refresh?: boolean;
}

export function createRunHelpers(configPath: string, root: string) {
  async function runCache(options: FullCacheRunOptions = {}) {
    const config = await loadConfig({ configPath });
    const events: AnalysisMetricMeasurement[] = [];
    const manager = new LiminaPreflightManager({
      config,
      analysisCache:
        options.cache === 'read-only' ? 'read-only' : options.cache !== false,
      forceAnalysisCache: options.force,
      metrics: {
        record: (event) => {
          events.push(event);
        },
      },
    });
    try {
      if (options.materialize) {
        await manager.ensureGeneratedArtifactsMaterialized();
      }
      let graph = await manager.ensureGeneratedGraph();
      const isPassed =
        !options.check ||
        (await isRunGraphCheckImpl(config, { preflight: manager }));
      if (!options.deferPublish) {
        await manager.publishAnalysisCache();
      }
      if (options.refresh) {
        createPreflightGenerationController(manager).startNextGeneration();
        graph = await manager.ensureGeneratedGraph();
        await manager.publishAnalysisCache();
      }
      const graphSnapshot = structuredClone({
        manifest: graph.manifest,
        ownershipPlan: graph.ownershipPlan,
        edges: graph.dependencyEdges,
      });
      return {
        graph: graphSnapshot,
        events,
        isPassed,
        ambiguities: manager.getFrameworkInferenceAmbiguities(),
      };
    } finally {
      manager.dispose();
    }
  }

  async function profileGraph(options: FullCacheRunOptions = {}) {
    const observer = new AnalysisObserver(
      'limina graph prepare',
      performance.now(),
    );
    observer.setRoot(root);
    const result = await runWithProfile(observer, () => runCache(options));
    observer.stop(result.isPassed);
    return { ...result, profile: observer.snapshot() };
  }

  return { runCache, profileGraph };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  toPortablePath(path.resolve(process.argv[1])) ===
    toPortablePath(path.resolve(fileURLToPath(import.meta.url)));

if (isDirectEntry) {
  const [mode, ...arguments_] = process.argv.slice(2);
  switch (mode) {
    case 'runCache': {
      const [configPath, root, optionsJson] = arguments_;
      const { runCache } = createRunHelpers(configPath!, root!);
      const options = JSON.parse(optionsJson ?? '{}') as FullCacheRunOptions;
      console.log(JSON.stringify(await runCache(options)));
      break;
    }
    case 'profileGraph': {
      const [configPath, root, optionsJson] = arguments_;
      const { profileGraph } = createRunHelpers(configPath!, root!);
      const options = JSON.parse(optionsJson ?? '{}') as FullCacheRunOptions;
      console.log(JSON.stringify(await profileGraph(options)));
      break;
    }
    case 'loadConfigPipelines': {
      const [configPath, loader] = arguments_;
      const config = await loadConfig({
        configPath: configPath!,
        configLoader: loader as LiminaConfigLoader,
      });
      console.log(
        JSON.stringify([
          config.pipelines ?? null,
          Object.isFrozen(config.pipelines),
        ]),
      );
      break;
    }
    default: {
      throw new Error(`Unknown full-cache-runner mode: ${mode ?? ''}`);
    }
  }
}
