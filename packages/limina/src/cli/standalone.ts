import type {
  BuiltinTaskName,
  ExecutableBuiltinTaskName,
  LiminaCommand,
  ResolvedLiminaConfig,
} from '#config/runner';
import { planCapabilitySubscriptions } from '#core';
import { shouldUseColor } from '#utils/reporting';
import { requestSignal } from '#utils/request-signal';
import { currentProfile } from '../application/analysis/observability';
import { defaultTaskFailureCode } from '../check-reporting/codes';
import {
  collectFrameworkInferenceIssues,
  formatFrameworkInferenceWarnings,
} from '../check-reporting/framework-inference';
import { writeStandaloneFailureInvocation } from '../check-reporting/invocation-snapshot';
import {
  createTaskFailureIssue,
  type LiminaCheckIssue,
} from '../check-reporting/snapshot';
import {
  createStandaloneInvocationCommand,
  renderGeneratedCommandVariants,
} from '../check-reporting/standalone-invocation-command';
import {
  createTaskProgressReporter,
  type TaskProgressReporter,
} from '../execution/progress';
import { firstIssueDetail, runObservedTask } from '../execution/task-observers';
import { formatErrorMessage, withDeferredCommandReports } from '../logger';
import { LiminaPreflightManager } from '../preflight';
import {
  beginDaemonFinish,
  currentDaemonSession,
  markDaemonPublished,
} from '../preflight/daemon-bridge';
import { loadStandaloneContext } from './command-runtime';
import { createCliFlow, runCheckWithCliFlowCleanup } from './flow';
import { currentInvocation, finishCommand } from './invocation';
import type { GlobalFlags, StandaloneIssueSession } from './types';

interface StandaloneOptions {
  clearScreen: false;
  deferSnapshot: true;
  flow: ReturnType<typeof createCliFlow>;
  issues: LiminaCheckIssue[];
  preflight: LiminaPreflightManager;
  progress?: TaskProgressReporter;
  report: { command: string; verbose?: boolean };
}

interface StandaloneCommand {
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
  run(
    config: ResolvedLiminaConfig,
    options: StandaloneOptions,
  ): Promise<boolean>;
}

interface StandaloneFlowState {
  commandError?: unknown;
  commandPassed: boolean;
  profileTaskStartedAt?: number;
  session?: StandaloneIssueSession;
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

async function writeStandaloneFailureSession(
  session: StandaloneIssueSession,
  error?: unknown,
): Promise<void> {
  const invocation = await writeStandaloneFailureInvocation({
    artifactNamespace: session.preflight.artifactNamespace,
    command: session.command,
    createFallbackIssue: () => createFallbackIssue(session, error),
    error,
    issues: [
      ...session.issues,
      ...collectFrameworkInferenceIssues(session.preflight),
    ],
    rootDir: session.config.rootDir,
  });
  const active = currentInvocation();
  if (active) active.result.invocationId = invocation.invocationId;
  const queryLines = formatInvocationQueryLines(
    session,
    invocation.invocationId,
  );
  process.stdout.write(
    `\nStandalone issue invocation: ${invocation.invocationId}\n${queryLines.join('\n')}\n`,
  );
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
    flow.intro(command);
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
    const detail =
      flags.verbose === true &&
      ['graph:check', 'source:check', 'proof:check'].includes(task)
        ? flow.tree(task.replace(':', ' '))
        : undefined;
    detail?.start();
    const isActionPassed = async () => {
      const didPass = await options.run(config, {
        clearScreen: false,
        deferSnapshot: true,
        flow,
        issues,
        preflight,
        progress: createTaskProgressReporter(detail),
        report: { command, verbose: flags.verbose },
      });
      requestSignal()?.throwIfAborted();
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
      if (isPassed) detail?.pass();
      else detail?.fail();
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
  const flow = createCliFlow();
  const state: StandaloneFlowState = { commandPassed: false };
  try {
    try {
      await runCheckWithCliFlowCleanup(flow, `limina ${options.domain}`, () =>
        isExecuteStandaloneCommand(options, flow, state),
      );
    } finally {
      if (
        !state.commandPassed &&
        state.session !== undefined &&
        !requestSignal()?.aborted
      ) {
        await writeStandaloneFailureSession(state.session, state.commandError);
      }
    }
  } finally {
    if (state.session !== undefined) {
      const warnings = formatFrameworkInferenceWarnings(
        collectFrameworkInferenceIssues(state.session.preflight),
        shouldUseColor(),
      );
      if (warnings.length > 0) process.stderr.write(`\n${warnings}\n`);
      state.session.preflight.dispose();
    }
  }
  finishCommand(state.commandPassed, state.session?.issues ?? []);
  markDaemonPublished();
}
