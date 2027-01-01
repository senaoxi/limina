import type { ResolvedLiminaConfig } from '#config/runner';
import type { DaemonRoute } from '../cli/daemon-policy';
import { loadConfiguredCheck } from '../cli/governance-actions';
import type {
  GovernanceCommand,
  PreinitializedCliFlow,
} from '../cli/invocation';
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

async function isCanPrepareBuildPipelineInDaemon(
  config: ResolvedLiminaConfig,
  pipeline: string,
): Promise<boolean> {
  const { effectiveConfigVersion } = await import('#config/analysis-version');
  if (effectiveConfigVersion(config) === undefined) return false;
  const { pipelines } = config;
  if (!pipelines || !Object.hasOwn(pipelines, pipeline)) return false;
  const steps = pipelines[pipeline];
  return (
    Array.isArray(steps) && steps.length === 1 && steps[0] === 'checker:build'
  );
}

async function createPreinitializedCheckFlow(
  command: GovernanceCommand,
): Promise<PreinitializedCliFlow | undefined> {
  if (!isSupportsInteractiveTerminal(process.env, process.stdout)) {
    return undefined;
  }
  const { createCliFlow, standaloneFlow } = await import('../cli/flow');
  let labels: readonly string[];
  let title: string;
  if (command.name === 'check') {
    if (command.pipeline !== undefined || command.flags.verbose === true)
      return undefined;
    labels = DEFAULT_CHECK_UI_DOMAINS;
    title = 'limina check';
  } else {
    const standalone = standaloneFlow(command.name, command.action === 'check');
    if (!standalone) return undefined;
    labels = [standalone.label];
    title = `limina ${standalone.label}`;
  }
  const flow = createCliFlow({ check: true });
  if (!flow.interactive) return undefined;
  flow.intro(title);
  const preplannedNodes = new Map<string, LiminaFlowTreeNode>();
  for (const label of labels) {
    preplannedNodes.set(
      label,
      flow.tree(label, {
        collapseChildrenOnPass: command.flags.verbose !== true,
      }),
    );
  }
  flow.setLiveFooter({
    command: title,
    detail: 'workspace daemon',
    phase: 'syncing',
  });
  return { adopted: false, flow, preplannedNodes };
}

export async function runDaemonCommand(
  command: GovernanceCommand,
  route: DaemonRoute,
): Promise<void> {
  const began = performance.now();
  const configCommand =
    command.name === 'checker'
      ? command.action === 'check' || command.configPath === undefined
        ? 'check'
        : 'build'
      : command.name;
  const { loadCliConfig } = await import('../cli/command-runtime');
  const config = await loadCliConfig(command.flags, configCommand);
  if (
    command.name === 'check' &&
    command.pipeline !== undefined &&
    !(await isCanPrepareBuildPipelineInDaemon(config, command.pipeline))
  ) {
    const runConfiguredCheck = await observeCliPhase(
      'cli.check-load',
      loadConfiguredCheck,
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
  const preinitializedFlow = await createPreinitializedCheckFlow(command);
  let isAborted = false;
  try {
    const result = await dispatch({
      command,
      config,
      configUs,
      preinitializedFlow,
      route,
      signal: controller.signal,
      structured: false,
    });
    isAborted = result.aborted !== undefined;
    if (!result.passed) process.exitCode = 1;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    if (preinitializedFlow !== undefined && !preinitializedFlow.adopted) {
      const { closeCliFlow } = await import('../cli/flow');
      const status =
        isAborted || controller.signal.aborted ? 'aborted' : 'failed';
      await closeCliFlow(
        preinitializedFlow.flow,
        `limina ${command.name} ${status}`,
      );
    }
  }
}
