import { effectiveConfigVersion } from '#config/analysis-version';
import type { ResolvedLiminaConfig } from '#config/runner';
import { loadCliConfig } from '../cli/command-runtime';
import { closeCliFlow, createCliFlow } from '../cli/flow';
import type {
  GovernanceCommand,
  PreinitializedCliFlow,
} from '../cli/invocation';
import { loadCliActions } from '../cli/load-actions';
import { observeCliPhase } from '../cli/profiling';
import type { GlobalFlags } from '../cli/types';
import { locateCheckIssueWorkspace } from '../cli/workspace-locator';
import type { LiminaFlowTreeNode } from '../flow';
import { isSupportsInteractiveTerminal } from '../terminal-environment';
import { dispatch, manage } from './client';

const DEFAULT_CHECK_UI_DOMAINS = [
  'graph check',
  'source check',
  'proof check',
  'checker check',
] as const;

export async function runDaemonAction(
  action: string,
  flags: GlobalFlags & { json?: boolean },
): Promise<void> {
  const { rootDir } = locateCheckIssueWorkspace({ configPath: flags.config });
  return manage(rootDir, action, flags.json === true);
}

function canPrepareBuildPipelineInDaemon(
  config: ResolvedLiminaConfig,
  pipeline: string,
): boolean {
  if (effectiveConfigVersion(config) === undefined) return false;
  const { pipelines } = config;
  if (!pipelines || !Object.hasOwn(pipelines, pipeline)) return false;
  const steps = pipelines[pipeline];
  return (
    Array.isArray(steps) && steps.length === 1 && steps[0] === 'checker:build'
  );
}

function createPreinitializedCheckFlow(
  command: GovernanceCommand,
): PreinitializedCliFlow | undefined {
  if (
    command.name !== 'check' ||
    command.pipeline !== undefined ||
    command.flags.verbose === true ||
    !isSupportsInteractiveTerminal(process.env, process.stdout)
  ) {
    return undefined;
  }
  const flow = createCliFlow({ check: true });
  if (!flow.interactive) return undefined;
  flow.intro('limina check');
  const preplannedNodes = new Map<string, LiminaFlowTreeNode>();
  for (const label of DEFAULT_CHECK_UI_DOMAINS) {
    preplannedNodes.set(
      label,
      flow.tree(label, { collapseChildrenOnPass: true }),
    );
  }
  flow.setLiveFooter({
    command: 'limina check',
    detail: 'workspace daemon',
    phase: 'syncing',
  });
  return { adopted: false, flow, preplannedNodes };
}

export async function runDaemonCommand(
  command: GovernanceCommand,
): Promise<void> {
  const began = performance.now();
  const configCommand =
    command.name === 'checker'
      ? command.action === 'check' || command.configPath === undefined
        ? 'check'
        : 'build'
      : command.name;
  const config = await loadCliConfig(command.flags, configCommand);
  if (
    command.name === 'check' &&
    command.pipeline !== undefined &&
    !canPrepareBuildPipelineInDaemon(config, command.pipeline)
  ) {
    const { runConfiguredCheck } = await observeCliPhase(
      'cli.check-load',
      loadCliActions,
    );
    await runConfiguredCheck({
      config,
      flags: command.flags,
      pipeline: command.pipeline,
    });
    return;
  }
  const configUs = Math.round((performance.now() - began) * 1000);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const preinitializedFlow = createPreinitializedCheckFlow(command);
  let isAborted = false;
  try {
    const result = await dispatch({
      command,
      config,
      configUs,
      preinitializedFlow,
      signal: controller.signal,
      structured: false,
    });
    isAborted = result.aborted !== undefined;
    if (!result.passed) process.exitCode = 1;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    if (preinitializedFlow !== undefined && !preinitializedFlow.adopted) {
      await closeCliFlow(
        preinitializedFlow.flow,
        isAborted || controller.signal.aborted
          ? 'limina check aborted'
          : 'limina check failed',
      );
    }
  }
}
