import { channel as lifecycleChannel } from 'node:diagnostics_channel';
import { statSync, utimesSync, writeFileSync } from 'node:fs';
import type { AnalysisMetricMeasurement } from '../../application/analysis/analysis-run';
import { loadConfig } from '../../config/loader';
import type { InputDependency } from '../../core/analysis-cache/contracts';
import { VueSemanticContext } from '../../core/vue-semantic/context-handle';
import { createLiminaArtifactNamespace } from '../../domain/artifacts/namespace';
import { isRunGraphCheckImpl } from '../../graph-check/runner';
import { AnalysisCacheController } from '../../preflight/analysis-cache';
import { createPreflightGenerationController } from '../../preflight/generation';
import { LiminaPreflightManager } from '../../preflight/manager';
import { ExecutionAdmission } from '../../typecheck/admission/execution-admission';
import { executeAuthorizedTypecheck } from '../../typecheck/checker/typecheck-execution';
import { createCheckerTarget } from '../../typecheck/targets';

export interface VueRunnerOptions {
  cache?: boolean | 'read-only';
  force?: boolean;
  refresh?: boolean;
  executionDrift?: {
    path: string;
    content: string;
    restoreMtime?: boolean;
  };
  handoff?: {
    dependency: InputDependency;
    oldTime: number;
    tool: string;
  };
}

interface LifecycleEvent {
  stage?: string;
  configPath?: string;
  contextId?: string;
}

const restored: { configPath: string; contextId: string; frozen: boolean }[] =
  [];
lifecycleChannel('limina.workflow.lifecycle').subscribe((message) => {
  const event = message as LifecycleEvent;
  if (event.stage === 'projectCacheResolved') {
    restored.push({
      configPath: event.configPath!,
      contextId: event.contextId!,
      frozen: Object.isFrozen(event),
    });
  }
});

const descriptor = Object.getOwnPropertyDescriptor(
  VueSemanticContext.prototype,
  'program',
)!;
const seen = new WeakSet<object>();
const counters = { vuePrograms: 0 };
Object.defineProperty(VueSemanticContext.prototype, 'program', {
  ...descriptor,
  get(this: VueSemanticContext) {
    const program = descriptor.get!.call(this) as object;
    if (!seen.has(program)) {
      seen.add(program);
      counters.vuePrograms += 1;
    }
    return program;
  },
});

const [configPath, optionsJson] = process.argv.slice(2);
const options = JSON.parse(optionsJson!) as VueRunnerOptions;
const config = await loadConfig({ configPath: configPath! });

if (options.handoff === undefined) {
  const events: AnalysisMetricMeasurement[] = [];
  const manager = new LiminaPreflightManager({
    config,
    analysisCache: options.cache ?? true,
    forceAnalysisCache: options.force,
    metrics: {
      record: (event) => {
        events.push(event);
      },
    },
  });

  try {
    await manager.ensureGeneratedArtifactsMaterialized();
    if (options.refresh) {
      createPreflightGenerationController(manager).startNextGeneration();
    }
    const graph = await manager.ensureGeneratedGraph();
    const isPassed = await isRunGraphCheckImpl(config, { preflight: manager });
    await manager.publishAnalysisCache();
    let execution:
      | { before: number | string; after: number | string; starts: number }
      | undefined;
    if (options.executionDrift) {
      const target = createCheckerTarget({
        checker: graph.checkers.find((checker) => checker.name === 'vue-tsc')!,
        configPath: graph.checkerEntries.get('vue-tsc')!,
        executionKind: 'build',
        projectRootDir: config.rootDir,
      });
      const admission = new ExecutionAdmission(manager, graph, [target]);
      let starts = 0;
      const run = () =>
        executeAuthorizedTypecheck({ admission }, target, () => {
          starts++;
          return { configPath: target.configPath, status: 0 };
        });
      const before = (await run()).status;
      const times = options.executionDrift.restoreMtime
        ? statSync(options.executionDrift.path)
        : undefined;
      writeFileSync(
        options.executionDrift.path,
        options.executionDrift.content,
      );
      if (times) {
        utimesSync(options.executionDrift.path, times.atime, times.mtime);
      }
      execution = { before, after: (await run()).status, starts };
    }
    const identities = graph.governedSources
      .values()
      .flatMap((units) => units.values())
      .flatMap((unit) =>
        unit.context.vueSemanticIdentity
          ? [
              {
                generation: unit.context.vueSemanticIdentity.generation,
                hasRuntime:
                  typeof unit.context.vueSemanticIdentity.toolchain.tsModule
                    .createProgram === 'function',
              },
            ]
          : [],
      )
      .toArray();
    const analysis = graph.dependencyAnalysis;
    const diagnostics = analysis?.diagnostics ?? [];
    const declarationAdapters =
      analysis?.declarationValidation?.receipts.map(
        (receipt) => receipt.authority.adapter,
      ) ?? [];
    const outputConfigs =
      graph.outputProjections?.map((receipt) => receipt.generatedConfig) ?? [];
    console.log(
      JSON.stringify({
        events,
        graph: { manifest: graph.manifest, ownershipPlan: graph.ownershipPlan },
        passed: isPassed,
        vuePrograms: counters.vuePrograms,
        identities,
        execution,
        diagnostics,
        declarationAdapters,
        outputConfigs,
        restored,
      }),
    );
  } finally {
    manager.dispose();
  }
} else {
  const { dependency, oldTime, tool } = options.handoff;
  const namespace = createLiminaArtifactNamespace({
    rootDir: config.rootDir,
    generation: 0,
  });
  const controller = new AnalysisCacheController(config, namespace);
  const previous = controller.cache.previous!;
  controller.cache.packageScopes = previous.header.packageScopes;
  await controller.analyze({
    analyze: async () => {},
    refresh: () => controller.refresh(),
  });
  const vue = Object.values(previous.vueContexts)[0]!;
  const wasDependency = vue.dependencies.some(
    (input) => input.inputId === dependency.inputId,
  );
  const isBefore = controller.cache.inputs.toolchainChanged;
  vue.dependencies.push(dependency);
  writeFileSync(tool, 'v2');
  utimesSync(tool, oldTime, oldTime);
  controller.refresh('producer-handoff');
  const version = controller.cache.inputs.records[dependency.inputId]?.version;
  console.log(
    JSON.stringify({
      before: isBefore,
      wasDependency,
      same: controller.cache.previous === previous,
      changed: controller.cache.inputs.toolchainChanged,
      newVersion:
        version !== undefined && version !== dependency.expectedVersion,
    }),
  );
}
