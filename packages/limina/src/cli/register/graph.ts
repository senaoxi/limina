import type { ResolvedLiminaConfig } from '#config/runner';
import { withRawSourceConfigCache } from '#utils/source-config-text';
import path from 'pathe';
import { currentProfile } from '../../application/analysis/observability';
import {
  isRunGraphCheck,
  isRunGraphPrepare,
  runGraphExport,
} from '../../commands/graph';
import { stringifyDependencyGraph } from '../../dependency-graph/runner';
import { runObservedTask } from '../../execution/task-observers';
import { markDaemonPublished } from '../../preflight/daemon-bridge';
import { loadCliConfig } from '../command-runtime';
import { currentInvocation } from '../invocation';
import { parseDependencyGraphView } from '../parse';
import { runStandaloneCommand } from '../standalone';
import type { GraphFlags } from '../types';

async function exportGraph(
  config: ResolvedLiminaConfig,
  flags: GraphFlags,
): Promise<void> {
  const graph = await runGraphExport(config, {
    outputPath: flags.output
      ? path.resolve(process.cwd(), flags.output)
      : undefined,
    view: parseDependencyGraphView(flags.view),
  });
  const invocation = currentInvocation();
  if (invocation?.structured) {
    invocation.result.graph = graph;
  } else if (flags.output === undefined) {
    process.stdout.write(stringifyDependencyGraph(graph));
  }
}

async function runGraphExportAction(flags: GraphFlags): Promise<void> {
  const config = await loadCliConfig(flags, 'graph');
  const observer = currentProfile();
  if (observer === undefined) {
    await exportGraph(config, flags);
    return;
  }
  observer.setPolicy(config.cache === false ? 'disabled' : 'read-only');
  const taskId = 'standalone-task';
  let runnerUs: number | undefined;
  let isPassed = false;
  try {
    await runObservedTask({
      observer,
      operation: 'execution.standalone-action',
      taskId,
      execute: async () => {
        const startedAt = performance.now();
        try {
          await exportGraph(config, flags);
        } finally {
          runnerUs = Math.round((performance.now() - startedAt) * 1000);
        }
      },
      isPassed: () => true,
    });
    isPassed = true;
  } finally {
    try {
      observer.task(taskId, {
        name: 'graph:export',
        runnerUs,
        state: isPassed ? 'passed' : 'failed',
      });
    } catch {
      // Profiling does not own the export result.
    }
  }
}

async function executeGraphAction(
  action: string,
  flags: GraphFlags,
): Promise<void> {
  if (action === 'export') {
    await runGraphExportAction(flags);
    markDaemonPublished();
    return;
  }
  if (action !== 'check' && action !== 'prepare') {
    throw new Error(
      `Unknown graph action "${action}". Expected check, prepare, or export.`,
    );
  }
  await runStandaloneCommand({
    domain: 'graph',
    task: `graph:${action}`,
    title: `Graph ${action}`,
    flags,
    analysisCache: action === 'prepare' || 'read-only',
    async run(config, options) {
      if (action === 'check') return isRunGraphCheck(config, options);
      const isPassed = await isRunGraphPrepare(config, options);
      if (isPassed) await options.preflight.publishAnalysisCache();
      return isPassed;
    },
  });
}

export function runGraphAction(
  action: string,
  flags: GraphFlags,
): Promise<void> {
  return withRawSourceConfigCache(() => executeGraphAction(action, flags));
}
