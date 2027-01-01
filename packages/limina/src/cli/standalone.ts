import type {
  BuiltinTaskName,
  ExecutableBuiltinTaskName,
  LiminaCommand,
  ResolvedLiminaConfig,
} from '#config/runner';
import { shouldUseColor } from '#utils/reporting';
import { requestSignal } from '#utils/request-signal';
import { currentProfile } from '../application/analysis/observability';
import { defaultTaskFailureCode } from '../check-reporting/codes';
import {
  collectFrameworkInferenceIssues,
  formatFrameworkInferenceWarnings,
  isFrameworkInferenceWarning,
} from '../check-reporting/framework-inference';
import { formatCheckIssueDetails } from '../check-reporting/human/report';
import {
  selectStandaloneFailureIssues,
  type StandaloneIssueInvocationSnapshot,
  writeStandaloneFailureInvocation,
} from '../check-reporting/invocation-snapshot';
import {
  createTaskFailureIssue,
  type LiminaCheckIssue,
  type LiminaCheckRunSummary,
} from '../check-reporting/snapshot';
import {
  createStandaloneInvocationCommand,
  renderGeneratedCommandVariants,
} from '../check-reporting/standalone-invocation-command';
import {
  formatCheckRunSummaryHuman,
  type StandaloneSummaryDomain,
} from '../check-reporting/summary';
import { planCapabilitySubscriptions } from '../core/facts/subscription';
import {
  createTaskProgressReporter,
  type TaskProgressReporter,
} from '../execution/progress';
import {
  createCheckRunRecorder,
  type LiminaCheckRunTaskStats,
} from '../execution/run-recorder';
import { withExecutionTaskContext } from '../execution/task-context';
import { firstIssueDetail, runObservedTask } from '../execution/task-observers';
import {
  taskId as createTaskId,
  type ExecutionTaskIdentity,
} from '../execution/tasks';
import type { LiminaFlowTreeNode } from '../flow';
import { formatErrorMessage, withDeferredCommandReports } from '../logger';
import { LiminaPreflightManager } from '../preflight';
import {
  beginDaemonFinish,
  currentDaemonSession,
  markDaemonPublished,
} from '../preflight/daemon-bridge';
import { loadStandaloneContext } from './command-runtime';
import {
  createCliFlow,
  runCheckWithCliFlowCleanup,
  standaloneFlow,
} from './flow';
import {
  currentInvocation,
  finishCommand,
  reportAfterCommand,
} from './invocation';
import type { GlobalFlags, StandaloneIssueSession } from './types';

interface StandaloneOptions {
  clearScreen: false;
  deferSnapshot: true;
  flow: ReturnType<typeof createCliFlow>;
  issues: LiminaCheckIssue[];
  onStats?: (stats: LiminaCheckRunTaskStats) => void;
  preflight: LiminaPreflightManager;
  progress?: TaskProgressReporter;
  report: { command: string; defer?: boolean; verbose?: boolean };
}

interface StandaloneCommand {
  outputBuildTarget?: string;
  command?: string;
  domain:
    | 'build'
    | 'checker'
    | 'graph'
    | 'package'
    | 'proof'
    | 'release'
    | 'source';
  subscriptionTasks?: readonly BuiltinTaskName[];
  task: ExecutableBuiltinTaskName;
  title: string;
  flags: GlobalFlags & { verbose?: boolean };
  configCommand?: LiminaCommand;
  analysisCache?: boolean | 'read-only';
  validate?(): void;
  publish?(session: StandaloneIssueSession): Promise<void>;
  formatDetails?(
    session: StandaloneIssueSession,
    hasColor: boolean,
  ): {
    details: string;
    matchedIssues?: readonly LiminaCheckIssue[];
  } | null;
  run(
    config: ResolvedLiminaConfig,
    options: StandaloneOptions,
  ): Promise<boolean>;
}

interface StandaloneFlowState {
  check?: {
    domain: StandaloneSummaryDomain;
    label: string;
    preplanned?: LiminaFlowTreeNode;
    run?: LiminaCheckRunSummary;
  };
  commandError?: unknown;
  commandPassed: boolean;
  profileTaskStartedAt?: number;
  session?: StandaloneIssueSession;
}

function startStandaloneCheck(
  session: StandaloneIssueSession,
  node: LiminaFlowTreeNode,
  domain: StandaloneSummaryDomain,
) {
  const task: ExecutionTaskIdentity = {
    generation: Number(session.preflight.run.generation),
    id: createTaskId(session.task),
    issueTask: session.task,
    kind: 'task',
    label: domain === 'build' ? 'build' : session.task,
  };
  const recorder = createCheckRunRecorder({
    command: session.command,
    configPath: session.config.configPath,
    plannedTasks: [task],
    rootDir: session.config.rootDir,
  });
  let stats: LiminaCheckRunTaskStats | undefined;
  node.start();
  const startedAt = performance.now();
  recorder.start(
    task,
    new Date(performance.timeOrigin + startedAt).toISOString(),
  );
  let completedAt = startedAt;
  return {
    async run(isTaskPassed: () => Promise<boolean>) {
      try {
        return await withExecutionTaskContext(task.id, isTaskPassed);
      } finally {
        completedAt = performance.now();
      }
    },
    onStats(value: LiminaCheckRunTaskStats) {
      stats = value;
    },
    finish(isPassed: boolean) {
      const durationMs = completedAt - startedAt;
      const result = {
        completedAt: new Date(
          performance.timeOrigin + completedAt,
        ).toISOString(),
        durationMs,
        stats,
      };
      if (isPassed) {
        recorder.pass(task, result);
        node.pass(undefined, { elapsedTimeMs: durationMs });
      } else {
        recorder.fail(task, result);
        node.fail(undefined, { elapsedTimeMs: durationMs });
      }
      const telemetry = currentDaemonSession()?.telemetryCollector?.snapshot();
      if (telemetry) recorder.recordDaemonTelemetry(telemetry);
      recorder.finish({ state: isPassed ? 'passed' : 'failed' });
      return recorder.getRunSummary();
    },
  };
}

function createFallbackIssue(session: StandaloneIssueSession, error: unknown) {
  return createTaskFailureIssue({
    code: defaultTaskFailureCode(session.task),
    filePath: session.config.configPath,
    fix: `Inspect the ${session.title.toLowerCase()} output, then rerun \`${session.command}\`.`,
    reason:
      error === undefined
        ? `${session.title} finished unsuccessfully without structured issue details.`
        : `${session.title} failed: ${formatErrorMessage(error)}.`,
    rootDir: session.config.rootDir,
    task: session.task,
    title: `${session.title} failed`,
  });
}

function formatInvocationQueryLines(
  session: StandaloneIssueSession,
  invocationId: string,
): string[] {
  const command = createStandaloneInvocationCommand(
    session.commandContext,
    invocationId,
  );
  return renderGeneratedCommandVariants(command).map(
    (variant) => `${variant.label}: ${variant.command}`,
  );
}

function writeStandaloneCheckSummary(
  options: StandaloneCommand,
  session: StandaloneIssueSession,
  domain: StandaloneSummaryDomain,
  run: LiminaCheckRunSummary,
  issues: readonly LiminaCheckIssue[],
): void {
  const hasColor = shouldUseColor();
  const { verbose } = options.flags;
  const report =
    issues.length > 0 ? options.formatDetails?.(session, hasColor) : undefined;
  const rerun =
    domain === 'build' && issues[0]?.task === 'checker:build'
      ? issues[0].verifyCommands?.[0]
      : undefined;
  const details =
    report?.details ??
    formatCheckIssueDetails({
      color: hasColor,
      command: rerun ?? session.command,
      issues,
      verbose,
    });
  if (details) process.stderr.write(`\n${details}\n`);
  const { rootDir } = session.config;
  const matchedIssues = report?.matchedIssues;
  reportAfterCommand((commandDurationMs) => {
    const summary = formatCheckRunSummaryHuman({
      color: hasColor,
      commandDurationMs,
      daemonBacked: run.daemon !== undefined,
      issues,
      rootDir,
      run,
      standalone: { domain, matchedIssues },
      verbose,
    });
    process.stdout.write(`\n${summary}\n`);
  });
}

async function reportStandaloneResult(
  options: StandaloneCommand,
  state: StandaloneFlowState,
): Promise<void> {
  const { check, session, commandError } = state;
  if (!session || requestSignal()?.aborted) return;
  const failure = state.commandPassed
    ? undefined
    : {
        artifactNamespace: session.preflight.artifactNamespace,
        command: session.command,
        createFallbackIssue: () => createFallbackIssue(session, commandError),
        error: commandError,
        issues: [
          ...session.issues,
          ...collectFrameworkInferenceIssues(session.preflight),
        ],
        rootDir: session.config.rootDir,
      };
  let invocation: StandaloneIssueInvocationSnapshot | undefined;
  try {
    if (failure) invocation = await writeStandaloneFailureInvocation(failure);
  } finally {
    if (check?.run) {
      const issues = failure
        ? (invocation?.issues ?? selectStandaloneFailureIssues(failure)).filter(
            (issue) => !isFrameworkInferenceWarning(issue),
          )
        : session.issues;
      writeStandaloneCheckSummary(
        options,
        session,
        check.domain,
        check.run,
        issues,
      );
    }
  }
  if (!invocation) return;
  const active = currentInvocation();
  if (active) active.result.invocationId = invocation.invocationId;
  const queryLines = formatInvocationQueryLines(
    session,
    invocation.invocationId,
  );
  const query = `\nStandalone issue invocation: ${invocation.invocationId}\n${queryLines.join('\n')}\n`;
  reportAfterCommand(() => {
    process.stdout.write(query);
  });
}

async function isExecuteStandaloneCommand(
  options: StandaloneCommand,
  flow: StandaloneOptions['flow'],
  state: StandaloneFlowState,
): Promise<boolean> {
  const observer = currentProfile();
  const taskId = 'standalone-task';
  const isExecute = async () => {
    const { domain, task, title, flags, analysisCache } = options;
    const command =
      options.command ??
      (domain === 'build'
        ? 'limina build'
        : `limina ${task.replace(':', ' ')}`);
    const { check } = state;
    if (!check?.preplanned) {
      flow.intro(command);
      if (check && flow.interactive) {
        flow.setLiveFooter({
          command,
          phase: currentDaemonSession() ? 'syncing' : 'preparing',
        });
      }
    }
    const detail = check
      ? (check.preplanned ??
        flow.tree(check.label, {
          collapseChildrenOnPass: flags.verbose !== true,
        }))
      : undefined;
    options.validate?.();
    const { commandContext, config } = await loadStandaloneContext(
      flags,
      options.configCommand ?? domain,
    );
    if (analysisCache !== undefined) {
      observer?.setPolicy(
        !analysisCache || config.cache === false
          ? 'disabled'
          : analysisCache === true
            ? 'read-write'
            : 'read-only',
      );
    }
    const preflight = new LiminaPreflightManager({
      outputBuildTarget: options.outputBuildTarget,
      config,
      ...(analysisCache && { analysisCache }),
      ...(domain === 'source' && {
        sourceQueries: 'standalone' as const,
        sourceOnly: true,
      }),
      ...(analysisCache !== false &&
        domain !== 'package' &&
        domain !== 'release' && {
          subscriptionPlan: planCapabilitySubscriptions(
            options.subscriptionTasks ?? [task],
          ),
        }),
    });
    const issues: LiminaCheckIssue[] = [];
    const session = {
      command,
      commandContext,
      config,
      issues,
      preflight,
      task,
      title,
    };
    state.session = session;
    if (observer !== undefined) state.profileTaskStartedAt = performance.now();
    const recording =
      check && detail
        ? startStandaloneCheck(session, detail, check.domain)
        : undefined;
    if (check && flow.interactive)
      flow.setLiveFooter({ command, phase: 'running' });
    const isActionPassed = async () => {
      const runTask = () =>
        options.run(config, {
          clearScreen: false,
          deferSnapshot: true,
          flow,
          issues,
          onStats: recording?.onStats,
          preflight,
          progress: createTaskProgressReporter(detail),
          report: {
            command,
            defer: check !== undefined,
            verbose: flags.verbose,
          },
        });
      const didPass = await (recording ? recording.run(runTask) : runTask());
      requestSignal()?.throwIfAborted();
      if (check && flow.interactive)
        flow.setLiveFooter({ command, phase: 'finalizing' });
      // Completed policy failures still have valid compiler observations.
      // Exceptions, cancellation and incomplete analysis cannot publish them.
      if (domain === 'source')
        await preflight.getAnalysisCache()?.publishSourceQueries();
      await beginDaemonFinish();
      await options.publish?.(session);
      return didPass;
    };
    let isPassed = false;
    try {
      isPassed = await (currentDaemonSession()?.completion
        ? withDeferredCommandReports(isActionPassed)
        : isActionPassed());
      return isPassed;
    } finally {
      if (check && recording) check.run = recording.finish(isPassed);
    }
  };
  let runnerCompletedAt: number | undefined;
  try {
    state.commandPassed = await (observer === undefined
      ? isExecute()
      : runObservedTask({
          observer,
          operation: 'execution.standalone-action',
          taskId,
          execute: async () => {
            try {
              return await isExecute();
            } finally {
              runnerCompletedAt = performance.now();
            }
          },
          isPassed: Boolean,
          failureDetail: () => firstIssueDetail(state.session?.issues),
        }));
    return state.commandPassed;
  } catch (error) {
    state.commandError = error;
    throw error;
  } finally {
    const { profileTaskStartedAt, session } = state;
    if (observer !== undefined)
      try {
        const isPassed = state.commandPassed;
        observer.task(taskId, {
          name: session?.task,
          runnerUs:
            profileTaskStartedAt === undefined ||
            runnerCompletedAt === undefined
              ? undefined
              : Math.round((runnerCompletedAt - profileTaskStartedAt) * 1000),
          state: isPassed ? 'passed' : 'failed',
        });
      } catch {
        // Profiling does not own the standalone result.
      }
  }
}

export async function runStandaloneCommand(
  options: StandaloneCommand,
): Promise<void> {
  const active = currentInvocation();
  const standalone = active?.structured
    ? undefined
    : standaloneFlow(
        options.domain,
        options.task === `${options.domain}:check`,
      );
  const preinitialized =
    standalone && !active?.preinitializedFlow?.adopted
      ? active?.preinitializedFlow
      : undefined;
  if (preinitialized) preinitialized.adopted = true;
  const flow =
    preinitialized?.flow ?? createCliFlow({ check: standalone !== undefined });
  const state: StandaloneFlowState = {
    commandPassed: false,
    check: standalone
      ? {
          ...standalone,
          preplanned: preinitialized?.preplannedNodes?.get(standalone.label),
        }
      : undefined,
  };
  try {
    try {
      await runCheckWithCliFlowCleanup(flow, `limina ${options.domain}`, () =>
        isExecuteStandaloneCommand(options, flow, state),
      );
    } finally {
      await reportStandaloneResult(options, state);
    }
  } finally {
    if (state.session !== undefined) {
      const warnings = formatFrameworkInferenceWarnings(
        collectFrameworkInferenceIssues(state.session.preflight),
        shouldUseColor(),
      );
      if (warnings.length > 0)
        reportAfterCommand(() => {
          process.stderr.write(`\n${warnings}\n`);
        });
      state.session.preflight.dispose();
    }
  }
  finishCommand(state.commandPassed, state.session?.issues ?? []);
  markDaemonPublished();
}
