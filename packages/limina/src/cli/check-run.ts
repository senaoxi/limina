import type { ResolvedLiminaConfig } from '#config/runner';
import { withCheckFileDigests } from '#utils/file-digest';
import { normalizeAbsolutePathIdentity } from '#utils/path';
import { shouldUseColor } from '#utils/reporting';
import { withRawSourceConfigCache } from '#utils/source-config-text';
import {
  currentProfile,
  observeWork,
} from '../application/analysis/observability';
import {
  collectFrameworkInferenceIssues,
  formatFrameworkInferenceWarnings,
} from '../check-reporting/framework-inference';
import { DEFAULT_VISIBLE_ISSUE_LIMIT } from '../check-reporting/inventory-presentation';
import {
  abortCheckAttempt,
  publishCheckAttempt,
} from '../check-reporting/snapshot/check-attempt-io';
import {
  type CheckRunSummaryHumanOptions,
  formatCheckRunSummaryHuman,
} from '../check-reporting/summary';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import type { RunExecutionResult } from '../execution/executor';
import { createCheckRunRecorder } from '../execution/run-recorder';
import { ExecutionTrace } from '../execution/trace';
import {
  createDefaultExecutionPlan,
  createExecutionPlan,
  runDefaultCheckWithResult,
  runPipelineWithResult,
} from '../pipeline/runner';
import { planPipelineSubscriptions } from '../pipeline/steps';
import { LiminaPreflightManager } from '../preflight';
import { currentDaemonSession } from '../preflight/daemon-bridge';
import {
  qualifyProfileRuntime,
  readProfileRuntimeExpectations,
} from '../profiling/runtime-expectations';
import { loadCliConfig } from './command-runtime';
import { createCliFlow, runCheckWithCliFlowCleanup } from './flow';
import {
  currentInvocation,
  finishCommand,
  reportAfterCommand,
} from './invocation';
import { createGlobalQueryContext } from './issue-inventory';
import { createSourceIssueReportOptions, parseRepeatedStrings } from './parse';
import { observeActiveCliPhase } from './profiling-runtime';
import type { CheckFlags } from './types';

interface CheckRunState {
  executionResult?: RunExecutionResult;
  passed: boolean;
  recorder?: ReturnType<typeof createCheckRunRecorder>;
}

type CheckPlanOptions = Parameters<typeof createDefaultExecutionPlan>[1];
type CheckPlan = ReturnType<typeof createDefaultExecutionPlan>;
type CheckFlow = ReturnType<typeof createCliFlow>;

interface CheckExecutionContext {
  command: string;
  daemonBacked: boolean;
  trace?: ExecutionTrace;
  config: ResolvedLiminaConfig;
  flow: CheckFlow;
  introAlreadyRendered: boolean;
  pipeline: string | undefined;
  plan: CheckPlan;
  planOptions: CheckPlanOptions;
  preflight: LiminaPreflightManager;
}

function writeCheckSummary(options: {
  commandDurationMs?: number;
  configPath: string;
  daemonBacked: boolean;
  flags: CheckFlags;
  rootDir: string;
  run: CheckRunSummaryHumanOptions['run'];
  issues: CheckRunSummaryHumanOptions['issues'];
}): void {
  const isVerbose = options.flags.verbose === true;
  const configPath =
    options.flags.config === undefined
      ? undefined
      : normalizeAbsolutePathIdentity(options.configPath);
  process.stdout.write(
    `\n${formatCheckRunSummaryHuman({
      color: shouldUseColor(),
      commandDurationMs: options.commandDurationMs,
      daemonBacked: options.daemonBacked,
      issues: options.issues,
      queryContext: {
        effectiveFormat: 'human',
        filters: {},
        global: createGlobalQueryContext(options.flags, configPath),
        limit: DEFAULT_VISIBLE_ISSUE_LIMIT,
        limitExplicit: false,
        verbose: isVerbose,
      },
      rootDir: options.rootDir,
      run: options.run,
      verbose: options.flags.verbose,
    })}\n`,
  );
}

function createCommandLabel(pipeline: string | undefined): string {
  return pipeline === undefined ? 'limina check' : `limina check ${pipeline}`;
}

// Admission and workspace binding precede the executor's normal attempt.
export async function recordEarlyCheckAbort(
  rootDirectory: string,
  pipeline: string | undefined,
  error: unknown,
): Promise<void> {
  const namespace = createLiminaArtifactNamespace({
    rootDir: rootDirectory,
    generation: 0,
  });
  const attempt = await publishCheckAttempt({
    command: createCommandLabel(pipeline),
    namespace,
  });
  await abortCheckAttempt({ attempt, error, namespace });
}

async function observeExpectedProfileRuntime(): Promise<void> {
  const profile = currentProfile();
  if (profile === undefined) return;
  const expectations = readProfileRuntimeExpectations();
  if (expectations === undefined) return;
  const runtime = await observeActiveCliPhase('profile.runtime-identity', () =>
    qualifyProfileRuntime(expectations),
  );
  profile.runtime({ entry: runtime.entryKind, treeHash: runtime.treeHash });
}

function createPlan(options: {
  config: ResolvedLiminaConfig;
  pipeline: string | undefined;
  planOptions: CheckPlanOptions;
}): CheckPlan {
  return options.pipeline === undefined
    ? createDefaultExecutionPlan(options.config, options.planOptions)
    : createExecutionPlan(
        options.config,
        options.pipeline,
        options.planOptions,
      );
}

function createRecorder(
  context: CheckExecutionContext,
): ReturnType<typeof createCheckRunRecorder> {
  return createCheckRunRecorder({
    command: context.command,
    trace: context.trace,
    configPath: context.config.configPath,
    pipeline: context.pipeline ?? 'default',
    plannedTasks: context.plan.tasks,
    rootDir: context.config.rootDir,
  });
}

async function executePlannedCheck(options: {
  context: CheckExecutionContext;
  recorder: ReturnType<typeof createCheckRunRecorder>;
}): Promise<RunExecutionResult> {
  const executionOptions = {
    ...options.context.planOptions,
    checkRunRecorder: options.recorder,
    executionPlan: options.context.plan,
    flow: options.context.flow,
  };
  return options.context.pipeline === undefined
    ? runDefaultCheckWithResult(options.context.config, executionOptions)
    : runPipelineWithResult(
        options.context.config,
        options.context.pipeline,
        executionOptions,
      );
}

async function isExecuteCheckFlow(
  context: CheckExecutionContext,
  state: CheckRunState,
): Promise<boolean> {
  if (!context.introAlreadyRendered) {
    context.flow.intro(context.command);
    if (context.flow.interactive) {
      context.flow.setLiveFooter({
        command: context.command,
        phase: context.daemonBacked ? 'syncing' : 'preparing',
      });
    }
  }
  state.recorder = createRecorder(context);
  state.executionResult = await executePlannedCheck({
    context,
    recorder: state.recorder,
  });
  return state.executionResult.passed;
}

function finalizeCheckRun(
  context: CheckExecutionContext,
  state: CheckRunState,
): void {
  const observer = currentProfile();
  observeWork(observer, 'cli.dispose', () => context.preflight.dispose());
  if (observer !== undefined && context.trace !== undefined) {
    try {
      const work = observer.start('profile.task-projection');
      context.trace.reportProfileTasks(observer, context.plan.tasks);
      const durationMs = state.recorder?.getRunSummary()?.durationMs;
      if (durationMs !== undefined)
        observer.runDuration(Math.round(durationMs * 1000));
      observer.finish(work);
    } catch {
      // A projection failure cannot replace the command result.
    }
  }
}

async function createExecutionContext(options: {
  config: ResolvedLiminaConfig;
  flags: CheckFlags;
  pipeline: string | undefined;
  trace?: ExecutionTrace;
}): Promise<CheckExecutionContext> {
  const { config } = options;
  const command = createCommandLabel(options.pipeline);
  const profile = currentProfile();
  const session = currentDaemonSession();
  const subscriptionPlan = observeWork(profile, 'cli.subscriptions', () =>
    session?.config === config &&
    session.command.name === 'check' &&
    session.command.pipeline === options.pipeline &&
    session.subscriptionPlan !== undefined
      ? session.subscriptionPlan
      : planPipelineSubscriptions(config, options.pipeline),
  );
  const requiresSemanticCache = subscriptionPlan.requiresSemanticFacts;
  profile?.setPolicy(
    !requiresSemanticCache || config.cache === false
      ? 'disabled'
      : options.flags.force === true
        ? 'forced'
        : 'read-write',
  );
  const preflight = observeWork(profile, 'cli.preflight', () =>
    LiminaPreflightManager.forCliCheck({
      config,
      analysisCache: requiresSemanticCache,
      forceAnalysisCache: options.flags.force === true,
      subscriptionPlan,
    }),
  );
  try {
    const sourceIssueReport = {
      ...createSourceIssueReportOptions(options.flags, command),
      defer: true,
    };
    const preinitialized = currentInvocation()?.preinitializedFlow;
    const hasReusableFlow =
      preinitialized !== undefined && !preinitialized.adopted;
    if (hasReusableFlow) preinitialized.adopted = true;
    const isDaemonBacked = session !== undefined;
    const planOptions: CheckPlanOptions = {
      checkIssueReport: {
        command,
        defer: true,
        verbose: options.flags.verbose,
      },
      cwd: process.cwd(),
      daemonBacked: isDaemonBacked,
      packageNames: parseRepeatedStrings(options.flags.package),
      preflight,
      preplannedFlowNodes: hasReusableFlow
        ? preinitialized.preplannedNodes
        : undefined,
      sourceIssueReport,
      verbose: options.flags.verbose,
    };
    const plan = observeWork(profile, 'cli.check-plan', () =>
      createPlan({
        config,
        pipeline: options.pipeline,
        planOptions,
      }),
    );
    const flow = hasReusableFlow
      ? preinitialized.flow
      : createCliFlow({ check: true });
    await observeExpectedProfileRuntime();
    return {
      command,
      daemonBacked: isDaemonBacked,
      trace: options.trace,
      config,
      flow,
      introAlreadyRendered: hasReusableFlow,
      pipeline: options.pipeline,
      plan,
      planOptions,
      preflight,
    };
  } catch (error) {
    preflight.dispose();
    throw error;
  }
}

export function runCliConfiguredCheck(options: {
  config?: ResolvedLiminaConfig;
  flags: CheckFlags;
  pipeline: string | undefined;
}): Promise<void> {
  return withCheckFileDigests(() =>
    withRawSourceConfigCache(() => runConfiguredCheck(options)),
  );
}

export async function runConfiguredCheck(options: {
  config?: ResolvedLiminaConfig;
  flags: CheckFlags;
  pipeline: string | undefined;
}): Promise<void> {
  const trace =
    currentProfile() === undefined ? undefined : new ExecutionTrace();
  const config =
    options.config ?? (await loadCliConfig(options.flags, 'check'));
  const context = await createExecutionContext({ ...options, config, trace });
  const state: CheckRunState = { passed: false };
  try {
    try {
      state.passed = await runCheckWithCliFlowCleanup(
        context.flow,
        context.command,
        () => isExecuteCheckFlow(context, state),
        () => {
          const outcome = state.executionResult?.outcome;
          if (outcome?.state !== 'blocked') return null;
          const blocker = outcome.blocker?.label.replaceAll(':', ' ');
          return blocker === undefined
            ? `${context.command} blocked`
            : `${context.command} blocked · ${blocker}`;
        },
      );
    } finally {
      finalizeCheckRun(context, state);
    }
  } catch (error) {
    const warnings = formatFrameworkInferenceWarnings(
      collectFrameworkInferenceIssues(context.preflight),
      shouldUseColor(),
    );
    if (warnings.length > 0) process.stderr.write(`\n${warnings}\n`);
    throw error;
  }
  const run = state.recorder?.getRunSummary();
  const issues = state.executionResult?.issues ?? [];
  finishCommand(state.passed, issues, run);
  if (run === undefined || state.executionResult === undefined) return;
  const { configPath, rootDir } = config;
  const { daemonBacked } = context;
  const { flags } = options;
  reportAfterCommand((commandDurationMs) =>
    observeWork(currentProfile(), 'cli.summary', () =>
      writeCheckSummary({
        commandDurationMs,
        configPath,
        daemonBacked,
        flags,
        rootDir,
        issues,
        run,
      }),
    ),
  );
}
