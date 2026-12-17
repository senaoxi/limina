import type { ResolvedLiminaConfig } from '#config/runner';
import type { CoreAnalysisPhase, CoreAnalysisPhaseObserver } from '#core';
import {
  collectUserTsconfigGraph,
  type UserTsconfigGraph,
} from '#core/tsconfig/actions';
import { LiminaStructuredError } from '../check-reporting/errors';
import {
  createTaskFailureIssue,
  type ExecutionPhaseItemSnapshot,
} from '../check-reporting/snapshot';
import { resolveOwnershipEntries } from '../core/build-graph/checker-ownership-entries';
import { getCycleDiagnosticGraph } from '../core/build-graph/problems';
import { measureGraphMaterialization } from '../execution/graph-materialization-progress';
import {
  measureTaskProgress,
  startTaskProgressTiming,
  type TaskProgressReporter,
} from '../execution/progress';
import { createPhaseItemStats } from '../execution/stats';
import type {
  ExecutionTask,
  ExecutionTaskRunResult,
  TaskId,
} from '../execution/tasks';
import { taskId } from '../execution/tasks';
import {
  type UserTsconfigValidationResult,
  validateUserTsconfigGraph,
} from '../graph-check/user-tsconfig-graph';
import { runGovernanceTaskThroughDaemon } from '../preflight/daemon-bridge';
import { runBuiltinTask } from './builtin-runner';
import { runCommandStep } from './command-runner';
import { getBuiltinTaskResources } from './resources';
import { getPipelineStepLabel } from './steps';
import type {
  BuiltinTaskResult,
  NormalizedPipelineStep,
  RunPipelineOptions,
} from './types';

function toExecutionTaskRunResult(
  result: BuiltinTaskResult,
): ExecutionTaskRunResult {
  return {
    issues: result.issues,
    sourceSnapshot: result.sourceSnapshot,
    stats: result.stats,
    status: result.disabled ? 'disabled' : result.passed ? 'passed' : 'failed',
  };
}

const pinnedProviderTasks = new Set<string>([
  'graph:check',
  'proof:check',
  'source:check',
]);

export function createBuiltinExecutionTask(options: {
  config: ResolvedLiminaConfig;
  generation: number;
  id: TaskId;
  pipelineOptions: RunPipelineOptions;
  step: Extract<NormalizedPipelineStep, { type: 'task' }>;
}): ExecutionTask {
  const shouldPinProviders = pinnedProviderTasks.has(options.step.name);
  return {
    failPolicy: 'continue',
    generation: options.generation,
    id: options.id,
    issueTask: options.step.name,
    kind: 'task',
    label: getPipelineStepLabel(options.step),
    order: 0,
    resources: getBuiltinTaskResources(options.step.name, options.config),
    run: async (context) => {
      const releaseProviders = shouldPinProviders
        ? context.preflight.retainActiveProviders()
        : undefined;
      const pinnedProviders = context.preflight.providers;
      const pinnedGraph = shouldPinProviders
        ? (context.preflight.getMaterializedGraph() ??
          context.preflight.getCycleDiagnosticGraph())
        : undefined;
      try {
        return toExecutionTaskRunResult(
          await runBuiltinTask(options.config, options.step.name, {
            ...options.pipelineOptions,
            flow: context.flow,
            generatedGraphProvider: () =>
              pinnedGraph === undefined
                ? context.preflight.ensureGeneratedGraph()
                : Promise.resolve(pinnedGraph),
            preflight: context.preflight,
            progress: context.progress,
            providers: pinnedProviders,
          }),
        );
      } finally {
        releaseProviders?.();
      }
    },
  };
}

export function createCommandExecutionTask(options: {
  config: ResolvedLiminaConfig;
  generation: number;
  id: TaskId;
  pipelineOptions: RunPipelineOptions;
  step: Extract<NormalizedPipelineStep, { type: 'command' }>;
}): ExecutionTask {
  return {
    failPolicy: 'stop-pipeline',
    generation: options.generation,
    id: options.id,
    invalidatesPreflight: true,
    issueTask: 'command',
    kind: 'command',
    label: getPipelineStepLabel(options.step),
    order: 0,
    resources: {
      exclusive: ['repository:snapshot', 'workspace:manifest', 'stdout'],
    },
    run: async (context) =>
      toExecutionTaskRunResult(
        await runCommandStep(options.config, options.step, {
          ...options.pipelineOptions,
          flow: context.flow,
          preflight: context.preflight,
          progress: context.progress,
          providers: context.preflight.providers,
        }),
      ),
  };
}

const coreAnalysisPhaseLabels: Record<CoreAnalysisPhase, string> = {
  'dependency-analysis': 'analyze workspace dependencies',
  'ownership-discovery': 'discover checker ownership',
  'ownership-finalization': 'finalize checker ownership',
};

function createCoreAnalysisPhaseObserver(
  progress: TaskProgressReporter | undefined,
  phases: ExecutionPhaseItemSnapshot[],
): CoreAnalysisPhaseObserver {
  return (phase) => {
    const label = coreAnalysisPhaseLabels[phase];
    const startedAt = performance.now();
    let finish: ((status: 'pass' | 'fail') => void) | undefined;
    try {
      const item = progress?.planItem(label);
      finish = startTaskProgressTiming(item, startedAt);
    } catch {
      // Flow reporting does not own the task outcome.
    }
    let isSettled = false;
    const settle = (status: 'pass' | 'fail'): void => {
      if (isSettled) return;
      isSettled = true;
      phases.push(
        createPhaseItemStats({
          durationMs: performance.now() - startedAt,
          name: label,
          status: status === 'pass' ? 'passed' : 'failed',
        }),
      );
      try {
        finish?.(status);
      } catch {
        // Flow reporting does not own the task outcome.
      }
    };
    return {
      fail: () => settle('fail'),
      pass: () => settle('pass'),
    };
  };
}

function createPhaseOnlyTaskStats(
  phases: readonly ExecutionPhaseItemSnapshot[],
) {
  return phases.length === 0
    ? undefined
    : { items: phases, passed: 0, total: 0 };
}

function createCoreAnalysisFailure(
  config: ResolvedLiminaConfig,
  error: unknown,
) {
  return createTaskFailureIssue({
    code: 'LIMINA_CORE_ANALYZE_FAILED',
    detailLines: [formatError(error)],
    filePath: config.configPath,
    fix: 'Inspect the core analysis failure, then rerun limina check.',
    reason:
      'Core semantic and dependency analysis failed before reference graph preparation started.',
    rootDir: config.rootDir,
    task: 'core:analyze',
    title: 'Core analysis failed',
  });
}

function getCoreAnalysisIssues(config: ResolvedLiminaConfig, error: unknown) {
  return error instanceof LiminaStructuredError
    ? error.issues
    : [createCoreAnalysisFailure(config, error)];
}

export function createCoreAnalysisTask(options: {
  config: ResolvedLiminaConfig;
  generation: number;
  segment: number;
}): ExecutionTask {
  return {
    failPolicy: 'continue',
    generation: options.generation,
    id: taskId(
      `preparation:core-analyze:g${options.generation}:s${options.segment}`,
    ),
    issueTask: 'core:analyze',
    kind: 'preparation',
    label: 'core:analyze',
    order: 0,
    resources: {
      read: ['repository:snapshot', 'workspace:manifest'],
    },
    run: async ({ preflight, progress }) => {
      const phases: ExecutionPhaseItemSnapshot[] = [];
      try {
        await preflight.ensureCoreAnalysisPrepared({
          onPhase: createCoreAnalysisPhaseObserver(progress, phases),
        });
        return {
          issues: [],
          stats: createPhaseOnlyTaskStats(phases),
          status: 'passed',
        };
      } catch (error) {
        return {
          issues: getCoreAnalysisIssues(options.config, error),
          stats: createPhaseOnlyTaskStats(phases),
          status: 'failed',
        };
      }
    },
  };
}

export function createMaterializationTask(options: {
  generation: number;
  segment: number;
}): ExecutionTask {
  return {
    failPolicy: 'continue',
    generation: options.generation,
    id: taskId(
      `preparation:graph-materialize:g${options.generation}:s${options.segment}`,
    ),
    issueTask: 'graph:materialize',
    kind: 'preparation',
    label: 'graph:materialize',
    order: 0,
    resources: {
      read: ['repository:snapshot', 'workspace:manifest'],
      write: ['workspace:generated-files'],
    },
    run: async ({ preflight, progress }) => {
      const phases: ExecutionPhaseItemSnapshot[] = [];
      const recordPhase = (phase: ExecutionPhaseItemSnapshot) => {
        phases.push(phase);
      };
      if (preflight.getCycleDiagnosticGraph() !== undefined) {
        return {
          issues: [],
          stats: createPhaseOnlyTaskStats(phases),
          status: 'failed',
        };
      }
      if (preflight.hasProducerReceipt()) {
        await measureTaskProgress(
          progress,
          'validate Svelte producer receipt',
          () => preflight.assertProducerReceiptCurrent(),
          undefined,
          recordPhase,
        );
        await measureGraphMaterialization({
          materialize: (onAccess) =>
            preflight.ensureGeneratedArtifactsMaterialized(onAccess),
          onPhase: recordPhase,
          progress,
          purpose: 'complete',
        });
        return {
          issues: [],
          stats: createPhaseOnlyTaskStats(phases),
          status: 'passed',
        };
      }
      const hasSvelte = await preflight.hasSvelteCheckProjects();
      const purpose = hasSvelte ? 'producer-build' : 'complete';
      try {
        await measureGraphMaterialization({
          materialize: (onAccess) =>
            purpose === 'complete'
              ? preflight.ensureGeneratedArtifactsMaterialized(onAccess)
              : preflight.ensureExecutionArtifactsMaterialized(
                  'producer-build',
                  onAccess,
                ),
          onPhase: recordPhase,
          progress,
          purpose,
        });
      } catch (error) {
        const diagnosticGraph = getCycleDiagnosticGraph(error);
        if (
          diagnosticGraph !== undefined &&
          error instanceof LiminaStructuredError &&
          diagnosticGraph.purpose === 'complete'
        ) {
          preflight.recordCycleDiagnosticGraph(diagnosticGraph, error.issues);
          return {
            issues: [],
            stats: createPhaseOnlyTaskStats(phases),
            status: 'failed',
          };
        }
        throw error;
      }
      return {
        issues: [],
        stats: createPhaseOnlyTaskStats(phases),
        status: 'passed',
      };
    },
  };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createWorkspaceValidationFailure(
  config: ResolvedLiminaConfig,
  error: unknown,
) {
  return createTaskFailureIssue({
    code: 'LIMINA_WORKSPACE_VALIDATION_FAILED',
    detailLines: [formatError(error)],
    filePath: config.configPath,
    fix: 'Repair workspace topology, package identities, or output roots, then rerun limina check.',
    reason: 'Workspace validation failed before dependent tasks started.',
    rootDir: config.rootDir,
    task: 'workspace:validate',
    title: 'Workspace validation failed',
  });
}

function getWorkspaceValidationIssues(
  config: ResolvedLiminaConfig,
  error: unknown,
) {
  return error instanceof LiminaStructuredError
    ? error.issues
    : [createWorkspaceValidationFailure(config, error)];
}

export function createWorkspaceValidationTask(options: {
  config: ResolvedLiminaConfig;
  generation: number;
  segment: number;
}): ExecutionTask {
  return {
    failPolicy: 'continue',
    generation: options.generation,
    id: taskId(
      `preparation:workspace-validate:g${options.generation}:s${options.segment}`,
    ),
    issueTask: 'workspace:validate',
    kind: 'preparation',
    label: 'workspace:validate',
    order: 0,
    resources: {
      read: ['repository:snapshot', 'workspace:manifest'],
    },
    run: async ({ preflight }) => {
      try {
        const daemonOutcome = preflight.isUsingCustomProviders
          ? undefined
          : await runGovernanceTaskThroughDaemon<
              UserTsconfigGraph,
              UserTsconfigValidationResult
            >({
              cache: !preflight.isForcedAnalysis,
              configPath: options.config.configPath,
              dataKind: 'user-tsconfig-graph',
              run: (userGraph) => {
                const validation = validateUserTsconfigGraph(
                  options.config,
                  userGraph,
                );
                return {
                  status: validation.passed ? 'ok' : 'error',
                  summary: {
                    checks: validation.nodeCount,
                    projects: validation.sourceCount,
                  },
                  value: validation,
                };
              },
              taskId: 'builtin:b2-user-graph',
            });
        if (daemonOutcome?.kind === 'executed' && !daemonOutcome.value.passed) {
          return { issues: daemonOutcome.value.issues, status: 'failed' };
        }
        const workspaceContext = await preflight.ensureWorkspaceValidated();
        if (daemonOutcome !== undefined) {
          return { issues: [], status: 'passed' };
        }
        const sourceConfigPaths = workspaceContext?.sourceConfigPaths ?? [];
        if (sourceConfigPaths.length > 0) {
          const pathIndex = await preflight.ensureWorkspacePathIndex();
          let entryConfigPaths: readonly string[] | undefined;
          try {
            const entries = await resolveOwnershipEntries({
              config: options.config,
              packageRootForPath: (configPath) =>
                pathIndex.findPackageForPath(configPath)?.directory,
              sourceConfigPaths,
            });
            entryConfigPaths = entries.activeEntryPaths;
          } catch {
            // Defer invalid checker.include target selection errors to their owning task.
            entryConfigPaths = undefined;
          }
          if (entryConfigPaths !== undefined && entryConfigPaths.length > 0) {
            const userGraph = collectUserTsconfigGraph({
              config: options.config,
              entryConfigPaths,
              isInActivatedRegion: (configPath) =>
                pathIndex.isSourceConfigPath(configPath),
            });
            const validation = validateUserTsconfigGraph(
              options.config,
              userGraph,
            );
            if (!validation.passed) {
              return { issues: validation.issues, status: 'failed' };
            }
          }
        }
        return { issues: [], status: 'passed' };
      } catch (error) {
        return {
          issues: getWorkspaceValidationIssues(options.config, error),
          status: 'failed',
        };
      }
    },
  };
}
